import { createHmac } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { posSettings } from "../../db/schema/posSettings.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { pricingSettings } from "../../db/schema/pricing.js";
import { products } from "../../db/schema/products.js";
import { userRoles } from "../../db/schema/userRoles.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import type { DiscountLimit } from "../../db/schema/salesControlPolicy.js";
import { recordAudit, recordAuditInTx, type Tx } from "../../services/audit.js";
import { consumeApprovalInTx } from "../../services/managerApproval.js";
import { canonicalJsonStringify } from "../../utils/canonicalJson.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { allocateProRata, getLinePricing, type DiscountInput } from "./utils/cartPricing.js";

const amount = z.number().min(0).max(10_000_000);
const limit = z.strictObject({ percent: z.number().min(0).max(100).optional(), amount: amount.optional() })
  .refine((value) => value.percent !== undefined || value.amount !== undefined, "Set an amount or percentage.");
const limits = z.record(z.string().regex(/^[1-9]\d{0,9}$/), limit)
  .refine((value) => Object.keys(value).length <= 500, "Configure at most 500 limits per scope.");

export const salesControlPolicySchema = z.strictObject({
  discountPolicy: z.strictObject({
    version: z.literal(1), defaultLimit: limit.optional(), roles: limits.optional(),
    categories: limits.optional(), products: limits.optional(),
  }).nullable().optional(),
  refundPolicy: z.strictObject({
    version: z.literal(1), returnWindowDays: z.number().int().min(1).max(3650).optional(),
    approvalAmount: amount.optional(), methodChanges: z.enum(["allow", "approval", "block"]).optional(),
  }).nullable().optional(),
}).refine((value) => value.discountPolicy !== undefined || value.refundPolicy !== undefined, "Select a policy to update.");

export async function getSalesControlPolicies(businessId: number) {
  const [[price], [pos]] = await Promise.all([
    db.select({ discountPolicy: pricingSettings.discountPolicy }).from(pricingSettings).where(eq(pricingSettings.businessId, businessId)),
    db.select({ refundPolicy: posSettings.refundPolicy }).from(posSettings).where(eq(posSettings.businessId, businessId)),
  ]);
  return { discountPolicy: price?.discountPolicy ?? null, refundPolicy: pos?.refundPolicy ?? null };
}

export async function updateSalesControlPolicies(businessId: number, actorUserId: number, patch: z.infer<typeof salesControlPolicySchema>) {
  await db.transaction(async (tx) => {
    if (patch.discountPolicy !== undefined) {
      await tx.insert(pricingSettings).values({ businessId, discountPolicy: patch.discountPolicy })
        .onConflictDoUpdate({ target: pricingSettings.businessId, set: { discountPolicy: patch.discountPolicy, updatedAt: new Date() } });
    }
    if (patch.refundPolicy !== undefined) {
      await tx.insert(posSettings).values({ businessId, refundPolicy: patch.refundPolicy })
        .onConflictDoUpdate({ target: posSettings.businessId, set: { refundPolicy: patch.refundPolicy, updatedAt: new Date() } });
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "sales.control_policy_changed", entityType: "business", entityId: businessId,
      afterState: patch,
    });
  });
  return getSalesControlPolicies(businessId);
}

export async function refundPolicyRequiresApproval(tx: Tx, input: {
  businessId: number; saleId: number; createdAt: Date | null; refundTotal: number;
  payoutAmount: number; method: "cash" | "store_credit" | "original_payment" | "original_tenders" | null;
  notes?: string | undefined;
}) {
  const [settings] = await tx.select({ policy: posSettings.refundPolicy }).from(posSettings)
    .where(eq(posSettings.businessId, input.businessId));
  const policy = settings?.policy;
  if (!policy) return false;
  if (policy.returnWindowDays !== undefined && (!input.createdAt ||
      Date.now() - input.createdAt.getTime() > policy.returnWindowDays * 86_400_000)) {
    throw new ConflictError("This sale is outside the configured return window.");
  }
  let changed = false;
  if (policy.methodChanges && policy.methodChanges !== "allow" && input.payoutAmount > 0 &&
      (input.method === "cash" || input.method === "store_credit")) {
    const payments = await tx.select({ method: salePayments.paymentMethod, amount: salePayments.amount })
      .from(salePayments).where(and(eq(salePayments.businessId, input.businessId), eq(salePayments.saleId, input.saleId)));
    const matching = payments.reduce((total, payment) => total + (payment.method === input.method ? payment.amount : 0), 0);
    // Original-payment allocation is independently capped by verified captures.
    changed = roundMoney(matching) < input.payoutAmount;
    if (changed && policy.methodChanges === "block") {
      throw new ConflictError("Refund policy requires the original payment method.");
    }
    if (changed && (input.notes?.trim().length ?? 0) < 3) {
      throw new BadRequestError("Enter a reason for changing the refund method.");
    }
  }
  return changed || (policy.approvalAmount !== undefined && input.refundTotal > 0 && input.refundTotal >= policy.approvalAmount);
}

export class DiscountLimitError extends ForbiddenError {
  constructor(readonly reviewKey: string, readonly audit: {
    businessId: number; locationId: number; actorUserId: number | null; amount: number; basis: number; operation: string;
  }) {
    super("A manager approval is required for the requested discount.", "DISCOUNT_APPROVAL_REQUIRED", { reviewKey });
  }
}

export async function auditDiscountDenial(error: unknown): Promise<never> {
  if (error instanceof DiscountLimitError) {
    const { businessId, locationId, actorUserId, amount, basis, operation } = error.audit;
    await recordAudit({
      businessId, locationId, actorUserId, action: "pricing.discount_limit_blocked",
      entityType: "checkout", metadata: { amount, basis, operation },
    });
  }
  throw error;
}

type DiscountLine = {
  variantId: number; productId: number; quantity: number; unitPrice: number;
  listUnitPrice?: number | null | undefined; discount: DiscountInput;
};

function exceedsLimit(ceiling: DiscountLimit | undefined, discount: number, basis: number) {
  return ceiling !== undefined && (
    (ceiling.amount !== undefined && discount > ceiling.amount) ||
    (ceiling.percent !== undefined && discount > roundMoney(basis * ceiling.percent / 100))
  );
}

/** Uses the checkout engine's line and cart discounts. Automatic promotions and coupons are excluded. */
export async function enforceDiscountPolicy(tx: Tx, input: {
  businessId: number; locationId: number; actorUserId: number | null; customerId: number | null;
  items: DiscountLine[]; cartDiscount: number; finalTotal: number; operation: string;
  token?: string | undefined; reason?: string | undefined;
}) {
  const lines = input.items.map((item) => {
    const line = getLinePricing(item.unitPrice, item.quantity, item.discount);
    const listed = roundMoney((item.listUnitPrice ?? item.unitPrice) * item.quantity);
    return { ...line, listed, override: Math.max(0, roundMoney(listed - line.base)) };
  });
  if (input.cartDiscount <= 0 && !lines.some((line) => line.discountAmount > 0 || line.override > 0)) return;
  const [settings] = await tx.select({ policy: pricingSettings.discountPolicy }).from(pricingSettings)
    .where(eq(pricingSettings.businessId, input.businessId));
  const policy = settings?.policy;
  if (!policy) return;
  const scope = { businessId: input.businessId, locationId: input.locationId };
  const allocations = allocateProRata(lines.map((line) => line.total), input.cartDiscount);
  const deviations = lines.map((line, i) =>
    roundMoney(line.discountAmount + line.override + Math.max(0, allocations[i] ?? 0)));
  const discounts = roundMoney(deviations.reduce((sum, value) => sum + value, 0));
  const listed = roundMoney(lines.reduce((sum, line) => sum + line.listed, 0));
  const memberships = await (input.actorUserId === null || !policy.roles ? [] : tx.select({ roleId: businessMemberships.roleId })
      .from(businessMemberships).where(and(eq(businessMemberships.businessId, scope.businessId),
        eq(businessMemberships.userId, input.actorUserId), eq(businessMemberships.status, "active"))));
  const assignments = await (input.actorUserId === null || !policy.roles ? [] : tx.select({ roleId: userRoles.roleId })
      .from(userRoles).where(and(eq(userRoles.businessId, scope.businessId), eq(userRoles.userId, input.actorUserId))));
  const productRows = await (!policy.categories ? [] : tx.select({ id: products.id, categoryId: products.categoryId }).from(products)
      .where(and(eq(products.businessId, scope.businessId), inArray(products.id, input.items.map((item) => item.productId)))));
  const roleLimits = [...memberships, ...assignments].flatMap(({ roleId }) => policy.roles?.[roleId] ?? []);
  const entireSaleLimits = roleLimits.length ? roleLimits : [policy.defaultLimit];
  const categories = new Map(productRows.map((row) => [row.id, row.categoryId]));
  const totalsByProduct = new Map<number, { basis: number; discount: number }>();
  const totalsByCategory = new Map<number, { basis: number; discount: number }>();
  function addTotal(totals: typeof totalsByProduct, id: number, index: number) {
    const total = totals.get(id) ?? { basis: 0, discount: 0 };
    total.basis = roundMoney(total.basis + (lines[index]?.listed ?? 0));
    total.discount = roundMoney(total.discount + (deviations[index] ?? 0));
    totals.set(id, total);
  }
  input.items.forEach(({ productId }, i) => {
    addTotal(totalsByProduct, productId, i);
    const categoryId = categories.get(productId);
    if (categoryId != null) addTotal(totalsByCategory, categoryId, i);
  });
  const violates = entireSaleLimits.some((ceiling) => exceedsLimit(ceiling, discounts, listed)) ||
    [...totalsByProduct].some(([id, total]) => exceedsLimit(policy.products?.[id], total.discount, total.basis)) ||
    [...totalsByCategory].some(([id, total]) => exceedsLimit(policy.categories?.[id], total.discount, total.basis));
  if (!violates) return;
  const reviewKey = createHmac("sha256", env.jwtSecret).update("sales-discount-policy:").update(canonicalJsonStringify({
    ...scope, policy, actor: input.actorUserId, customer: input.customerId, items: input.items.map(({ variantId, quantity, unitPrice }) => ({ variantId, quantity, unitPrice })),
    deviations, finalTotal: input.finalTotal, operation: input.operation,
  })).digest("hex");
  const reason = input.reason?.trim();
  if (!input.token || !reason) {
    throw new DiscountLimitError(reviewKey, {
      ...scope, actorUserId: input.actorUserId, amount: discounts, basis: listed, operation: input.operation,
    });
  }
  const approval = await consumeApprovalInTx(tx, scope.businessId, {
    token: input.token, opType: "pricing.discount_limit", actorUserId: input.actorUserId,
    locationId: scope.locationId, payload: { reviewKey, reason, locationId: scope.locationId },
  });
  await recordAuditInTx(tx, {
    ...scope, actorUserId: input.actorUserId, action: "pricing.discount_limit_approved",
    entityType: "manager_approval", entityId: approval.id, approvalId: approval.id,
    metadata: { amount: discounts, basis: listed, operation: input.operation },
  });
}
