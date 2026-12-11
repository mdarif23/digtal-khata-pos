import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { applyCommissionDefaults } from "./commission.defaults.js";
import {
  commissionEntries,
  commissionRules,
  commissionSettlements,
  salesTargets,
  type CommissionPolicy,
  type CommissionLineBasis,
  type SalesTargetMetric,
  type SalesTargetScope,
} from "../../db/schema/commission.js";
import { sales } from "../../db/schema/sales.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { users } from "../../db/schema/users.js";
import { recordAuditInTx, recordAudit } from "../../services/audit.js";
import {
  BadRequestError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { getBusinessTimezone, todayForBusiness, type DbOrTx } from "../../services/ledger.js";
import { businessLocalDate, formatMinor } from "../../utils/money.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { locations } from "../../db/schema/locations.js";
import { categories } from "../../db/schema/categories.js";
import { brands } from "../../db/schema/brands.js";
import { customerGroups } from "../../db/schema/pricing.js";
import { inventoryHealthActions } from "../../db/schema/inventoryHealthActions.js";
import { listEligibleSalespeople, resolveCommissionAttribution, type CommissionAttribution } from "./commission.attribution.js";
import { computeCommission, fractionOf, minor, ratio } from "./commission.calculations.js";
import { accrueCommission, commissionBalanceInTx, reduceCommissionLiability } from "./commission.finance.js";
import { assertCommissionCanProgress } from "./commission.disputes.js";
import { notifyInTx } from "../../services/notifications.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { referralForSale } from "./commission.referral.js";
import { allocateByMerchandise, reconcileFulfillmentCostAwards, recordedPaymentFees } from "./commission.fulfillmentCosts.js";
import { attributedCustomerSql, identityJoinsSql } from "../customerIntelligence/customerAnalytics.js";

/**
 * Salesperson & commission engine (Phase 5 — master prompt Feature 13).
 *
 * Rules match on (scope, user) at SALE COMPLETION; each matched rule writes
 * ONE ledger entry per sale+user+rule (unique constraint = idempotent).
 * Refunds write NEGATIVE reversed entries — history is never deleted.
 * Lifecycle is forward-only: pending → approved → payable → paid.
 * Percentage-of-profit uses the sale's cost snapshot (finalTotal − COGS
 * basis via cost_at_sale sums) — documented precision in the report.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CommissionMethod =
  | "percentage_of_sales"
  | "fixed_per_sale"
  | "fixed_per_unit"
  | "percentage_of_contribution"
  | "percentage_of_profit";

export interface CommissionRuleInput {
  name: string;
  calcMethod: CommissionMethod;
  rate: number;
  categoryId?: number | null | undefined;
  productId?: number | null | undefined;
  userId?: number | null | undefined;
  isActive?: boolean | undefined;
  policy?: CommissionPolicy | undefined;
  draft?: boolean | undefined;
  useBusinessDefaults?: boolean | undefined;
}

function assertRate(input: CommissionRuleInput): void {
  if (input.rate < 0) {
    throw new BadRequestError("Commission rate cannot be negative.");
  }
  if (input.calcMethod.startsWith("percentage_")) {
    if (input.rate > 100) {
      throw new BadRequestError("Percentage rates cannot exceed 100.");
    }
  }
}

export async function validateRule(tx: Tx, businessId: number, input: CommissionRuleInput) {
  assertRate(input);
  const policy = input.policy;
  if ([policy?.paidAtCheckout, policy?.deferUntilPaid, policy?.earnByInstallment].filter(Boolean).length > 1) {
    throw new BadRequestError("Choose one payment eligibility policy.");
  }
  if (policy?.customerOutcome === "qualified_referral" && policy.earnByInstallment) {
    throw new BadRequestError("Referral commission is reviewed after the return window and full payment.");
  }
  if (policy?.includeFulfillmentCosts && (input.calcMethod !== "percentage_of_contribution"
    || !["custom_storefront", "woocommerce"].includes(policy.channel ?? "") || policy.monthlyLimit !== undefined
    || policy.earnByInstallment || policy.customerOutcome || policy.clearanceActionId !== undefined)) {
    throw new BadRequestError("Use fulfillment costs on an online contribution rule without installment, monthly cap, CRM or clearance policies.");
  }
  if (policy?.source === "due_collection" && (input.calcMethod !== "percentage_of_sales"
    || input.categoryId != null || input.productId != null || policy.variantId != null || policy.brandId != null
    || policy.minMarginPercent != null || policy.paidAtCheckout || policy.deferUntilPaid || policy.deferUntilDelivered
    || policy.clearanceActionId != null || policy.customerOutcome || policy.earnByInstallment)) {
    throw new BadRequestError("Collection rules must be percentage-based and use collection-level eligibility.");
  }
  if (policy?.startsOn && policy.endsOn && policy.startsOn > policy.endsOn) {
    throw new BadRequestError("The rule ends before it starts.");
  }
  if (policy?.clearanceActionId != null) {
    if (!policy.startsOn || !policy.endsOn || policy.minMarginPercent == null || input.calcMethod === "fixed_per_sale") {
      throw new BadRequestError("Clearance incentives require start and end dates, a minimum gross margin and a line-based rate.");
    }
    const today = await todayForBusiness(tx, businessId);
    const [action] = await tx.select({ variantId: inventoryHealthActions.variantId, locationId: inventoryHealthActions.locationId })
      .from(inventoryHealthActions).where(and(eq(inventoryHealthActions.businessId, businessId),
        eq(inventoryHealthActions.id, policy.clearanceActionId), eq(inventoryHealthActions.status, "in_progress"),
        eq(inventoryHealthActions.type, "clearance"), sql`EXISTS (
          SELECT 1 FROM inventory_batches batch JOIN product_variants variant
            ON variant.business_id=batch.business_id AND variant.id=batch.variant_id
          JOIN products product ON product.business_id=variant.business_id AND product.id=variant.product_id
          WHERE batch.business_id=${businessId} AND batch.location_id=${inventoryHealthActions.locationId}
            AND batch.variant_id=${inventoryHealthActions.variantId} AND batch.quantity_remaining > 0
            AND (batch.expiry_date IS NULL OR batch.expiry_date >= ${today}::date)
            AND variant.status IS DISTINCT FROM 'inactive' AND product.status IS DISTINCT FROM 'inactive'
        )`));
    if (!action || (policy.variantId != null && action.variantId !== policy.variantId)
      || (policy.locationId != null && action.locationId !== policy.locationId)) {
      throw new BadRequestError("Select an approved clearance action with sellable stock in the rule scope.");
    }
  }
  if (input.userId != null) await assertBusinessMember(tx, businessId, input.userId);
  if (policy?.memberUserIds?.length) {
    if (input.userId != null) throw new BadRequestError("Choose a personal override or a plan assignment.");
    const members = await tx.select({ userId: businessMemberships.userId }).from(businessMemberships)
      .where(and(eq(businessMemberships.businessId, businessId), inArray(businessMemberships.userId, policy.memberUserIds)));
    if (members.length !== policy.memberUserIds.length) throw new BadRequestError("Every assignee must belong to the business.");
  }
  const scopes = [
    input.productId == null ? null : tx.select({ id: products.id }).from(products)
      .where(and(eq(products.businessId, businessId), eq(products.id, input.productId))),
    input.categoryId == null ? null : tx.select({ id: categories.id }).from(categories)
      .where(and(eq(categories.businessId, businessId), eq(categories.id, input.categoryId))),
    policy?.variantId == null ? null : tx.select({ id: productVariants.id }).from(productVariants)
      .where(and(eq(productVariants.businessId, businessId), eq(productVariants.id, policy.variantId))),
    policy?.locationId == null ? null : tx.select({ id: locations.id }).from(locations)
      .where(and(eq(locations.businessId, businessId), eq(locations.id, policy.locationId))),
    policy?.brandId == null ? null : tx.select({ id: brands.id }).from(brands)
      .where(and(eq(brands.businessId, businessId), eq(brands.id, policy.brandId))),
    policy?.customerGroupId == null ? null : tx.select({ id: customerGroups.id }).from(customerGroups)
      .where(and(eq(customerGroups.businessId, businessId), eq(customerGroups.id, policy.customerGroupId))),
  ];
  for (const scope of scopes) {
    if (scope && !(await scope).length) throw new BadRequestError("Commission scope is outside the business.");
  }
}

async function assertBusinessMember(tx: Tx | typeof db, businessId: number, userId: number) {
  const [member] = await tx.select({ id: businessMemberships.id }).from(businessMemberships)
    .where(and(eq(businessMemberships.businessId, businessId), eq(businessMemberships.userId, userId)));
  if (!member) throw new BadRequestError("Select a member of this business.");
}

export async function createRule(businessId: number, actorUserId: number | null, input: CommissionRuleInput) {
  return db.transaction(async (tx) => {
    const configured = await applyCommissionDefaults(businessId, input, tx);
    await validateRule(tx, businessId, configured);
    const [row] = await tx.insert(commissionRules).values({
      businessId, name: configured.name, calcMethod: configured.calcMethod, rate: configured.rate,
      categoryId: configured.categoryId ?? null, productId: configured.productId ?? null,
      userId: configured.userId ?? null, isActive: configured.isActive ?? true, policy: configured.policy ?? {},
      authoredBy: actorUserId, reviewState: configured.draft ? "draft" : "published",
      effectiveOn: configured.draft ? null : await nextEffectiveDay(tx, businessId, configured.policy),
    }).returning();
    if (!row) throw new Error("Rule insert returned no row.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.rule_created",
      entityType: "commission_rule", entityId: row.id, afterState: row });
    return row;
  });
}

export type CommissionRulePatch = { [Key in keyof CommissionRuleInput]?: CommissionRuleInput[Key] | undefined };

async function nextEffectiveDay(tx: Tx, businessId: number, policy?: CommissionPolicy) {
  const today = await todayForBusiness(tx, businessId);
  return policy?.startsOn && policy.startsOn > today ? policy.startsOn : today;
}

export async function updateRule(businessId: number, actorUserId: number | null, ruleId: number, input: CommissionRulePatch) {
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(commissionRules).where(and(
      eq(commissionRules.id, ruleId), eq(commissionRules.businessId, businessId),
    )).for("update");
    if (!existing) throw new NotFoundError("Commission rule not found.");
    if (existing.planId !== null) throw new ConflictError("Update this rule through a new version of its commission plan.");
    if (existing.reviewState === "in_review") throw new ConflictError("Return this revision to draft before editing.");
    const successor = await tx.select({ id: commissionRules.id }).from(commissionRules)
      .where(eq(commissionRules.previousRuleId, ruleId));
    if (successor.length) throw new ConflictError("This commission rule has a newer version.");
    const merged = {
      name: input.name ?? existing.name, rate: input.rate ?? existing.rate,
      calcMethod: input.calcMethod ?? existing.calcMethod as CommissionMethod,
      categoryId: input.categoryId === undefined ? existing.categoryId : input.categoryId,
      productId: input.productId === undefined ? existing.productId : input.productId,
      userId: input.userId === undefined ? existing.userId : input.userId,
      isActive: input.isActive ?? existing.isActive, policy: input.policy ?? existing.policy,
    };
    await validateRule(tx, businessId, merged);
    const isDraft = existing.reviewState === "draft" || input.draft === true;
    const [row] = existing.reviewState === "draft"
      ? await tx.update(commissionRules).set({ ...merged, authoredBy: actorUserId, updatedAt: new Date() })
        .where(and(eq(commissionRules.id, ruleId), eq(commissionRules.businessId, businessId))).returning()
      : await tx.insert(commissionRules).values({
        ...merged, businessId, previousRuleId: ruleId, familyId: existing.familyId ?? existing.id, authoredBy: actorUserId,
        reviewState: isDraft ? "draft" : "published", effectiveOn: isDraft ? null : await nextEffectiveDay(tx, businessId, merged.policy),
      }).returning();
    if (!row) throw new Error("Rule version insert returned no row.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.rule_versioned",
      entityType: "commission_rule", entityId: row.id, beforeState: existing, afterState: row });
    return row;
  });
}

export function transitionCommissionRule(businessId: number, id: number, actorUserId: number, action: "submit" | "return" | "publish" | "archive") {
  return db.transaction(async (tx) => {
    const where = and(eq(commissionRules.id, id), eq(commissionRules.businessId, businessId));
    const [rule] = await tx.select().from(commissionRules).where(where).for("update");
    if (!rule) throw new NotFoundError("Commission plan not found.");
    if (rule.planId !== null) throw new ConflictError("Review this rule through its commission plan.");
    const successor = await tx.select({ id: commissionRules.id }).from(commissionRules)
      .where(and(eq(commissionRules.businessId, businessId), eq(commissionRules.previousRuleId, id)));
    if (successor.length) throw new ConflictError("This commission plan has a newer version.");
    const allowed: string[] = {
      draft: ["submit", "archive"], in_review: ["return", "publish"],
      published: ["archive"], archived: [],
    }[rule.reviewState];
    if (!allowed.includes(action)) throw new ConflictError("This commission plan cannot make that transition.");
    if (action === "publish" && rule.authoredBy === actorUserId) {
      throw new ForbiddenError("A different reviewer must publish the submitted plan.");
    }
    const changes = action === "publish"
      ? { reviewState: "published" as const, effectiveOn: await nextEffectiveDay(tx, businessId, rule.policy) }
      : { reviewState: action === "submit" ? "in_review" as const : action === "return" ? "draft" as const : "archived" as const };
    const [updated] = action === "archive" && rule.reviewState === "published"
      ? await tx.insert(commissionRules).values({
        businessId, name: rule.name, calcMethod: rule.calcMethod, rate: rule.rate, categoryId: rule.categoryId, productId: rule.productId,
        userId: rule.userId, policy: rule.policy, isActive: false, authoredBy: actorUserId, familyId: rule.familyId ?? id,
        previousRuleId: id, effectiveOn: await todayForBusiness(tx, businessId), reviewState: "archived",
      }).returning()
      : await tx.update(commissionRules).set({ ...changes, updatedAt: new Date() }).where(where).returning();
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.plan_" + action,
      entityType: "commission_rule", entityId: updated?.id ?? id, beforeState: rule, afterState: updated ?? null });
    return updated;
  });
}

export function listRules(businessId: number) {
  return db.select().from(commissionRules).where(and(eq(commissionRules.businessId, businessId), sql`
    NOT EXISTS (SELECT 1 FROM commission_rules successor WHERE successor.previous_rule_id = ${commissionRules.id})
  `)).orderBy(desc(commissionRules.id));
}

type Rule = typeof commissionRules.$inferSelect;

export async function rulesEffectiveOn(tx: DbOrTx, businessId: number, day: string) {
  const family = sql`coalesce(${commissionRules.familyId}, ${commissionRules.id})`;
  return tx.selectDistinctOn([family]).from(commissionRules).where(and(
    eq(commissionRules.businessId, businessId),
    inArray(commissionRules.reviewState, ["published", "archived"]),
    sql`coalesce(${commissionRules.effectiveOn},
      case when ${commissionRules.reviewState} = 'published' then date '0001-01-01' end) <= ${day}::date`,
  )).orderBy(family, sql`${commissionRules.effectiveOn} DESC NULLS LAST`, desc(commissionRules.id));
}

async function applyMonthlyLimit(tx: Tx, businessId: number, userId: number, rule: Rule, month: string, amount: bigint) {
  if (rule.policy.monthlyLimit === undefined) return amount;
  const [balance] = await tx.select({ earned: sql<string>`coalesce(sum(${commissionEntries.amount}), 0)::text` })
    .from(commissionEntries).innerJoin(commissionRules, and(eq(commissionRules.id, commissionEntries.ruleId),
      eq(commissionRules.businessId, commissionEntries.businessId))).where(and(
        eq(commissionEntries.businessId, businessId), eq(commissionEntries.salespersonUserId, userId),
        sql`coalesce(${commissionRules.familyId}, ${commissionRules.id}) = ${rule.familyId ?? rule.id}`,
        sql`${commissionEntries.amount} > 0 AND ${commissionEntries.evidence}->>'earningMonth' = ${month}`,
      ));
  const remaining = minor(rule.policy.monthlyLimit) - minor(balance?.earned ?? "0");
  return remaining > 0n ? (amount < remaining ? amount : remaining) : 0n;
}

function lockCommissionMonth(tx: Tx, businessId: number, month: string) {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"commission:" + businessId + ":" + month}, 0))`);
}

async function customerQualification(tx: Tx, businessId: number, saleId: number, customerId: number, day: string) {
  const { rows } = await tx.execute<{ customer: number }>(sql`
    SELECT coalesce((SELECT target_id FROM crm_customer_links WHERE business_id=${businessId} AND source_id=${customerId}), ${customerId}) AS customer
  `);
  const customer = rows[0]!.customer;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"commission-customer:" + businessId + ":" + customer},0))`);
  const result = await tx.execute<{ verified: boolean; claimed: boolean; lastDay: string | null }>(sql`
    WITH identities AS (SELECT ${customer} AS id UNION SELECT source_id FROM crm_customer_links
      WHERE business_id=${businessId} AND target_id=${customer})
    SELECT EXISTS (SELECT 1 FROM crm_acquisitions a WHERE a.business_id=${businessId} AND a.customer_id IN (SELECT id FROM identities)
      AND a.source <> 'referral' AND a.created_at <= (SELECT created_at FROM sales WHERE id=${saleId} AND business_id=${businessId})) AS verified,
      EXISTS (SELECT 1 FROM commission_entries e WHERE e.business_id=${businessId}
        AND e.evidence->>'crmFirstCustomerId' IN (SELECT id::text FROM identities)) AS claimed,
      (SELECT max((purchase_date AT TIME ZONE 'UTC' AT TIME ZONE b.timezone)::date)::text
        FROM sales sale JOIN businesses b ON b.id=sale.business_id
        WHERE sale.business_id=${businessId} AND sale.id<>${saleId} AND sale.status='completed'
          AND sale.final_total>0 AND sale.customer_id IN (SELECT id FROM identities)
          AND (sale.purchase_date, sale.id) < (SELECT purchase_date, id FROM sales WHERE id=${saleId} AND business_id=${businessId})
          AND (purchase_date AT TIME ZONE 'UTC' AT TIME ZONE b.timezone)::date <= ${day}::date) AS "lastDay"
  `);
  return { customer, ...result.rows[0]! };
}

function specificity(rule: Rule) {
  return (rule.userId !== null ? 64 : rule.policy.memberUserIds?.length ? 32 : 0) + (rule.policy.variantId != null ? 16
    : rule.productId !== null ? 8 : rule.categoryId !== null || rule.policy.brandId != null ? 4 : 0)
    + (rule.policy.locationId != null || rule.policy.channel != null || rule.policy.customerGroupId != null ? 2 : 0);
}

export async function calculateCommissionsForSaleInTx(
  tx: Tx,
  input: { businessId: number; saleId: number; commissionAttribution: CommissionAttribution[] },
) {
  const { businessId, saleId, commissionAttribution } = input;
  const [invoice] = await tx.update(sales).set({ commissionCalculatedAt: new Date() })
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId),
      eq(sales.status, "completed"), isNull(sales.commissionCalculatedAt)))
    .returning({ locationId: sales.locationId, channel: sales.channel, createdAt: sales.createdAt, saleDate: sales.saleDate,
      fulfillmentStatus: sales.fulfillmentStatus,
      customerId: sales.customerId,
      paymentStatus: sales.paymentStatus, customerGroupId: sales.customerGroupId });
  if (!invoice) return 0;
  const timezone = await getBusinessTimezone(tx, businessId);
  const day = businessLocalDate(invoice.channel === "offline" ? invoice.saleDate : invoice.createdAt ?? new Date(), timezone);
  const rules = (await rulesEffectiveOn(tx, businessId, day)).filter(({ policy, isActive }) =>
    isActive && policy.source !== "due_collection"
    && (policy.locationId == null || policy.locationId === invoice.locationId)
    && (policy.customerGroupId == null || policy.customerGroupId === invoice.customerGroupId)
    && (!policy.channel || policy.channel === invoice.channel)
    && (!policy.startsOn || policy.startsOn <= day)
    && (!policy.endsOn || day <= policy.endsOn)
    && (!policy.paidAtCheckout || invoice.paymentStatus === "paid"),
  ).sort((a, b) => specificity(b) - specificity(a)
    || (b.policy.priority ?? 0) - (a.policy.priority ?? 0) || a.id - b.id);
  if (!rules.length) return 0;
  const crm = invoice.customerId != null && rules.some((rule) => rule.policy.customerOutcome)
    ? await customerQualification(tx, businessId, saleId, invoice.customerId, day) : null;
  const referral = rules.some((rule) => rule.policy.customerOutcome === "qualified_referral")
    ? await referralForSale(tx, businessId, saleId, timezone) : null;
  const clearanceIds = rules.flatMap((rule) => rule.policy.clearanceActionId == null ? [] : [rule.policy.clearanceActionId]);
  const clearance = clearanceIds.length && invoice.locationId !== null
    ? await tx.select({ id: inventoryHealthActions.id, variantId: inventoryHealthActions.variantId }).from(inventoryHealthActions)
      .where(and(eq(inventoryHealthActions.businessId, businessId), eq(inventoryHealthActions.locationId, invoice.locationId),
        eq(inventoryHealthActions.status, "in_progress"), inArray(inventoryHealthActions.id, clearanceIds))) : [];
  const earningMonth = day.slice(0, 7);

  const lines = await tx.select({
    saleItemId: saleItems.id, variantId: saleItems.variantId, quantity: saleItems.quantity,
    revenue: saleItems.commissionRevenue, cost: saleItems.commissionCost,
    commissionUserId: saleItems.commissionUserId, commissionMembershipId: saleItems.commissionMembershipId,
    productId: productVariants.productId, categoryId: products.categoryId, brandId: products.brandId,
  }).from(saleItems)
    .innerJoin(productVariants, and(eq(productVariants.id, saleItems.variantId), eq(productVariants.businessId, businessId)))
    .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
    .where(and(eq(saleItems.saleId, saleId), eq(saleItems.businessId, businessId)))
    .orderBy(saleItems.id);
  const paymentFees = invoice.paymentStatus === "paid" && rules.some((rule) => rule.calcMethod === "percentage_of_contribution")
    ? await recordedPaymentFees(tx, businessId, saleId) : null;
  const fees = paymentFees === null ? new Map<number, string>() : allocateByMerchandise(lines, paymentFees);
  if (rules.some((rule) => rule.policy.monthlyLimit !== undefined)) await lockCommissionMonth(tx, businessId, earningMonth);

  const hasLineOverrides = lines.some((line) => line.commissionUserId !== null);
  const participants = new Map(commissionAttribution.map((share) => [share.userId, share]));
  for (const line of lines) {
    if (line.commissionUserId !== null && line.commissionMembershipId !== null && !participants.has(line.commissionUserId)) {
      participants.set(line.commissionUserId, { userId: line.commissionUserId, membershipId: line.commissionMembershipId, shareBps: 0 });
    }
  }
  const invoiceRevenue = hasLineOverrides ? lines.reduce((total, line) => total + minor(line.revenue ?? "0"), 0n) : 0n;
  const assignedShares = new Map<string, number>();
  let written = 0;
  for (const share of participants.values()) {
    const matches = rules.filter((rule) => {
      if (!(rule.userId === share.userId || (rule.userId === null
        && (!rule.policy.memberUserIds?.length || rule.policy.memberUserIds.includes(share.userId))))) return false;
      if (!rule.policy.customerOutcome) return true;
      if (rule.policy.customerOutcome === "qualified_referral") return referral?.qualifyingAmount === true;
      if (!crm) return false;
      if (rule.policy.customerOutcome === "first_verified_purchase") return crm.verified && !crm.claimed && crm.lastDay === null;
      if (!crm.lastDay) return false;
      return rule.policy.customerOutcome === "repeat_purchase"
        || Date.parse(day) - Date.parse(crm.lastDay) >= (rule.policy.inactivityDays ?? 90) * 86_400_000;
    });
    const allocated = new Map<Rule, CommissionLineBasis[]>();
    for (const line of lines) {
      if (line.revenue === null || minor(line.revenue) <= 0n) continue;
      const lineShare = line.commissionUserId === null ? share.shareBps : line.commissionUserId === share.userId ? 10_000 : 0;
      if (lineShare === 0) continue;
      const candidateRules = matches.filter((rule) =>
        (rule.policy.variantId == null || rule.policy.variantId === line.variantId)
        && (rule.policy.clearanceActionId == null || clearance.some((action) => action.id === rule.policy.clearanceActionId && action.variantId === line.variantId))
        && (rule.calcMethod !== "percentage_of_contribution" || (line.cost !== null && (rule.policy.includeFulfillmentCosts || fees.has(line.saleItemId))))
        && (rule.policy.brandId == null || rule.policy.brandId === line.brandId)
        && (rule.productId === null || rule.productId === line.productId)
        && (rule.categoryId === null || rule.categoryId === line.categoryId));
      let replacementMatched = false;
      for (const rule of candidateRules) {
        if (!rule.policy.stack && replacementMatched) continue;
        const scoped = allocated.get(rule) ?? [];
        scoped.push({ saleItemId: line.saleItemId, quantity: line.quantity, revenue: line.revenue, cost: line.cost,
          ...(rule.calcMethod === "percentage_of_contribution" ? { directCost: rule.policy.includeFulfillmentCosts ? "0.00" : fees.get(line.saleItemId) ?? null } : {}),
          ...(hasLineOverrides ? { shareBps: lineShare } : {}) });
        allocated.set(rule, scoped);
        if (!rule.policy.stack) replacementMatched = true;
      }
    }

    let fixedSaleMatched = false;
    for (const rule of matches) {
      const basis = allocated.get(rule);
      if (!basis?.length) continue;
      if (!rule.policy.stack && rule.calcMethod === "fixed_per_sale" && fixedSaleMatched) continue;
      const shareBps = hasLineOverrides
        ? Number(ratio(basis.reduce((sum, line) => sum + minor(line.revenue) * BigInt(line.shareBps!), 0n), invoiceRevenue))
        : share.shareBps;
      const allocationKey = hasLineOverrides ? null : rule.id + ":" + basis.map((line) => line.saleItemId).join(",");
      const precedingShareBps = allocationKey === null ? 0 : assignedShares.get(allocationKey) ?? 0;
      const result = computeCommission(rule.calcMethod as CommissionMethod, rule.rate, basis, shareBps, rule.policy, precedingShareBps);
      if (allocationKey !== null) assignedShares.set(allocationKey, precedingShareBps + shareBps);
      if (result.amount <= 0n) continue;
      const award = await applyMonthlyLimit(tx, businessId, share.userId, rule, earningMonth, result.amount);
      if (award <= 0n) continue;
      if (rule.policy.clearanceActionId != null) {
        const margin = computeCommission("percentage_of_profit", 100, basis, shareBps).amount;
        if (margin < award) continue;
      }
      if (!rule.policy.stack && rule.calcMethod === "fixed_per_sale") fixedSaleMatched = true;
      const referralBasis = rule.policy.customerOutcome === "qualified_referral" ? referral : null;
      const requiresInvoicePayment = (rule.policy.deferUntilPaid === true || referralBasis !== null) && invoice.paymentStatus !== "paid";
      const installmentBasis = rule.policy.earnByInstallment === true && invoice.paymentStatus !== "paid";
      const requiresDelivery = rule.policy.deferUntilDelivered === true
        && (invoice.channel === "woocommerce" || invoice.channel === "custom_storefront")
        && !["delivered", "picked_up"].includes(invoice.fulfillmentStatus);
      const rows = await tx.insert(commissionEntries).values({
        businessId, saleId, salespersonUserId: share.userId, ruleId: rule.id, ruleNameSnapshot: rule.name,
        calcMethod: rule.calcMethod, rate: rule.rate, amount: Number(formatMinor(award)),
        baseAmount: Number(formatMinor(result.base)), status: requiresInvoicePayment || requiresDelivery || installmentBasis || referralBasis || rule.policy.includeFulfillmentCosts ? "calculated" : "pending",
        evidence: { membershipId: share.membershipId, shareBps, lines: basis, requiresInvoicePayment, requiresDelivery, earningMonth,
          installmentBasis, ...(crm && rule.policy.customerOutcome === "first_verified_purchase" ? { crmFirstCustomerId: crm.customer } : {}),
          ...(referralBasis ? { referralAcquisitionId: referralBasis.acquisitionId, referralEligibleOn: referralBasis.eligibleOn } : {}),
          ...(rule.policy.includeFulfillmentCosts ? { fulfillmentCostBasis: true, precedingShareBps,
            calculationLimits: { minMarginPercent: rule.policy.minMarginPercent, minRevenue: rule.policy.minRevenue, maxAmount: rule.policy.maxAmount } } : {}) },
      }).onConflictDoNothing().returning({ id: commissionEntries.id });
      written += rows.length;
    }
  }
  if (rules.some((rule) => rule.policy.earnByInstallment)) await reconcileInstallmentCommissionInTx(tx, businessId, saleId);
  if (rules.some((rule) => rule.policy.includeFulfillmentCosts)) await reconcileFulfillmentCostAwards(tx, businessId, saleId);
  return written;
}

export async function releaseEligibleInvoiceCommissionInTx(tx: Tx, businessId: number, saleId: number) {
  await tx.update(commissionEntries).set({ status: "pending", updatedAt: new Date() }).where(and(
    eq(commissionEntries.businessId, businessId), eq(commissionEntries.saleId, saleId),
    eq(commissionEntries.status, "calculated"), sql`EXISTS (
      SELECT 1 FROM sales invoice WHERE invoice.id = ${commissionEntries.saleId}
        AND invoice.business_id = ${commissionEntries.businessId} AND invoice.status = 'completed'
        AND (coalesce(${commissionEntries.evidence}->>'requiresInvoicePayment', 'false') = 'false'
          OR (invoice.payment_status = 'paid' AND NOT EXISTS (
            SELECT 1 FROM receivable_write_offs debt WHERE debt.business_id = invoice.business_id
              AND debt.sale_id = invoice.id AND debt.reversal_journal_id IS NULL)))
        AND (coalesce(${commissionEntries.evidence}->>'requiresDelivery', 'false') = 'false'
          OR invoice.fulfillment_status IN ('delivered', 'picked_up'))
        AND (${commissionEntries.evidence}->>'requiresInvoicePayment' = 'true'
          OR ${commissionEntries.evidence}->>'requiresDelivery' = 'true')
    ) AND coalesce(${commissionEntries.evidence}->>'installmentBasis', 'false') = 'false'
      AND NOT (${commissionEntries.evidence} ? 'referralAcquisitionId')
      AND NOT (${commissionEntries.evidence} ? 'fulfillmentCostBasis')`,
  ));
  await reconcileInstallmentCommissionInTx(tx, businessId, saleId);
  await reconcileFulfillmentCostAwards(tx, businessId, saleId);
}

async function reconcileInstallmentCommissionInTx(tx: Tx, businessId: number, saleId: number) {
  const rows = await tx.select().from(commissionEntries).where(and(eq(commissionEntries.businessId, businessId),
    eq(commissionEntries.saleId, saleId), sql`(${commissionEntries.evidence}->>'installmentBasis' = 'true'
      OR ${commissionEntries.eventKey} like 'vesting:%')`)).orderBy(commissionEntries.id).for("update");
  if (!rows.length) return;
  const [invoice] = await tx.select({ total: sales.finalTotal, due: sales.dueAmount, fulfillment: sales.fulfillmentStatus, status: sales.status,
    returned: sql<string>`coalesce((select sum(r.refund_total) from sale_refunds r where r.business_id=${businessId} and r.sale_id=${saleId}),0)::text`,
    writtenOff: sql<string>`coalesce((select sum(w.amount) from receivable_write_offs w where w.business_id=${businessId}
      and w.sale_id=${saleId} and w.reversal_journal_id is null),0)::text` })
    .from(sales).where(and(eq(sales.businessId, businessId), eq(sales.id, saleId)));
  if (!invoice) return;
  const netInvoice = minor(invoice.total ?? 0) - minor(invoice.returned);
  const collected = netInvoice - minor(invoice.due ?? 0) - minor(invoice.writtenOff);
  for (const root of rows.filter((row) => row.evidence?.installmentBasis)) {
    const basis = await commissionBalanceInTx(tx, root);
    const goal = invoice.status === "completed"
      && (!root.evidence?.requiresDelivery || ["delivered", "picked_up", "partially_returned"].includes(invoice.fulfillment))
      && netInvoice > 0n && collected > 0n && basis.net > 0n
      ? ratio(basis.net * (collected < netInvoice ? collected : netInvoice), netInvoice) : 0n;
    const awards = rows.filter((row) => row.correctionOfEntryId === root.id);
    const balances = [];
    for (const award of awards) balances.push({ award, balance: await commissionBalanceInTx(tx, award) });
    const vested = balances.reduce((sum, row) => sum + row.balance.net, 0n);
    if (goal > vested) {
      await tx.insert(commissionEntries).values({
        businessId, saleId, salespersonUserId: root.salespersonUserId, ruleId: root.ruleId, ruleNameSnapshot: root.ruleNameSnapshot,
        calcMethod: root.calcMethod, rate: root.rate, baseAmount: root.baseAmount, amount: Number(formatMinor(goal - vested)),
        status: "pending", correctionOfEntryId: root.id, eventKey: `vesting:${root.id}:${awards.length}`,
        reason: "Commission vested from recorded invoice payment",
      });
    } else if (goal < vested) {
      let rest = vested - goal;
      for (const { award, balance } of balances.toReversed()) {
        if (rest === 0n) break;
        if (balance.net <= 0n) continue;
        const change = rest < balance.net ? rest : balance.net;
        // The root row is locked, so each invocation can append only the remaining difference.
        const [adjustment] = await tx.insert(commissionEntries).values({
          businessId, saleId, salespersonUserId: award.salespersonUserId, ruleId: award.ruleId, ruleNameSnapshot: award.ruleNameSnapshot,
          calcMethod: award.calcMethod, rate: award.rate, baseAmount: award.baseAmount, amount: -Number(formatMinor(change)),
          status: "reversed", originalEntryId: award.id, reason: "Recorded eligible invoice collection decreased",
        }).returning();
        if (adjustment && award.recognizedAmount !== null) await reduceCommissionLiability(tx, award, adjustment);
        rest -= change;
      }
    }
  }
}

export async function recordCollectionCommissionInTx(tx: Tx, input: {
  businessId: number; saleId: number; paymentId: number; collectorId: number | null; amount: number;
  locationId: number | null;
}) {
  const { businessId, saleId, paymentId, collectorId, amount, locationId } = input;
  if (collectorId === null) return;
  const [invoice] = await tx.select({ channel: sales.channel, customerGroupId: sales.customerGroupId }).from(sales).where(and(
    eq(sales.id, saleId), eq(sales.businessId, businessId), eq(sales.status, "completed"),
  ));
  if (!invoice) return;
  const day = businessLocalDate(new Date(), await getBusinessTimezone(tx, businessId));
  const candidates = (await rulesEffectiveOn(tx, businessId, day)).filter((rule) => rule.isActive && rule.policy.source === "due_collection");
  if (!candidates.length) return;
  const [collector] = await listEligibleSalespeople(tx, businessId, locationId, [collectorId]);
  if (!collector) return;
  const earningMonth = day.slice(0, 7);
  const rules = candidates.filter(({ userId, policy }) =>
    (userId === null || userId === collectorId) && (policy.locationId == null || policy.locationId === locationId)
      && (!policy.memberUserIds?.length || policy.memberUserIds.includes(collectorId))
      && (!policy.channel || policy.channel === invoice.channel) && (!policy.startsOn || policy.startsOn <= day)
      && (policy.customerGroupId == null || policy.customerGroupId === invoice.customerGroupId)
      && (!policy.endsOn || day <= policy.endsOn) && (policy.minRevenue ?? 0) <= amount,
  ).sort((a, b) => specificity(b) - specificity(a) || (b.policy.priority ?? 0) - (a.policy.priority ?? 0) || a.id - b.id);
  const replacement = rules.find((rule) => !rule.policy.stack);
  if (rules.some((rule) => rule.policy.monthlyLimit !== undefined)) await lockCommissionMonth(tx, businessId, earningMonth);
  for (const rule of rules.filter((item) => item.policy.stack || item === replacement)) {
    const computed = computeCommission("percentage_of_sales", rule.rate,
      [{ saleItemId: 0, quantity: 1, revenue: amount.toFixed(2), cost: null }], 10_000, rule.policy);
    if (computed.amount <= 0n) continue;
    const award = await applyMonthlyLimit(tx, businessId, collectorId, rule, earningMonth, computed.amount);
    if (award <= 0n) continue;
    await tx.insert(commissionEntries).values({
      businessId, saleId, salespersonUserId: collectorId, ruleId: rule.id, ruleNameSnapshot: rule.name,
      calcMethod: rule.calcMethod, rate: rule.rate, baseAmount: amount,
      amount: Number(formatMinor(award)), status: "pending",
      evidence: { membershipId: collector.membershipId, shareBps: 10_000, lines: [], earningMonth },
      eventKey: `collection:${paymentId}:${rule.id}`, reason: `Allocated collection #${paymentId}`,
    }).onConflictDoNothing();
  }
}

export async function reverseCommissionsForRefundInTx(
  tx: Tx,
  input: {
    businessId: number; saleId: number; refundId: number | null;
    cumulativeRefundTotal: number; saleFinalTotal: number;
    returnedQuantities?: ReadonlyMap<number, number>;
  },
) {
  const { businessId, saleId, refundId, returnedQuantities } = input;
  const key = refundId === null ? "void" : `refund:${refundId}`;
  const entries = await tx.select().from(commissionEntries).where(and(
    eq(commissionEntries.businessId, businessId), eq(commissionEntries.saleId, saleId),
  )).orderBy(commissionEntries.id).for("update");
  for (const original of entries) {
    if (original.status === "reversed" || original.refundId !== null || original.evidence?.fulfillmentCostBasis
      || original.correctionOfEntryId !== null || original.eventKey?.startsWith("incentive:") || original.amount <= 0) continue;
    const related = entries.filter((entry) => entry.originalEntryId === original.id
      || (entry.originalEntryId === null && entry.refundId !== null
        && entry.ruleId === original.ruleId && entry.salespersonUserId === original.salespersonUserId));
    if (related.some((entry) => entry.adjustmentKey === key)) continue;
    const prior = related.reduce((total, entry) => total - minor(entry.amount), 0n);
    const priorRefund = related.reduce((total, entry) => entry.adjustmentKey?.startsWith("manual:")
      ? total : total - minor(entry.amount), 0n);
    const full = minor(original.amount);
    let cumulative = full;
    if (refundId !== null && original.evidence?.lines.length && returnedQuantities) {
      const lines = original.evidence.lines;
      const weights = lines.map((line) => {
        const weight = original.calcMethod === "fixed_per_unit" ? BigInt(Math.round(line.quantity * 1000))
          : original.calcMethod === "percentage_of_contribution" ? minor(line.revenue) - minor(line.cost ?? "0") - minor(line.directCost ?? "0")
            : original.calcMethod === "percentage_of_profit" ? minor(line.revenue) - minor(line.cost ?? "0") : minor(line.revenue);
        return weight * BigInt(line.shareBps ?? 10_000);
      });
      const basis = weights.reduce((sum, weight) => sum + weight, 0n);
      const returned = lines.reduce((sum, line, index) => sum
        + fractionOf(weights[index]!, returnedQuantities.get(line.saleItemId) ?? 0, line.quantity), 0n);
      cumulative = basis > 0n && returned > 0n ? ratio(full * returned, basis) : 0n;
    } else if (refundId !== null) {
      cumulative = fractionOf(full, input.cumulativeRefundTotal, input.saleFinalTotal);
    }
    const requestedReversal = cumulative - priorRefund;
    const increment = requestedReversal > full - prior ? full - prior : requestedReversal;
    if (increment <= 0n) continue;
    const [adjustment] = await tx.insert(commissionEntries).values({
      businessId, saleId, salespersonUserId: original.salespersonUserId, ruleId: original.ruleId,
      ruleNameSnapshot: original.ruleNameSnapshot, calcMethod: original.calcMethod, rate: original.rate,
      baseAmount: original.baseAmount, amount: -Number(formatMinor(increment)), status: "reversed",
      refundId, originalEntryId: original.id, adjustmentKey: key,
      reason: refundId === null ? "Sale voided" : `Commission adjusted for refund #${refundId}`,
    }).onConflictDoNothing().returning();
    if (adjustment && original.recognizedAmount !== null) await reduceCommissionLiability(tx, original, adjustment);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export async function transitionEntry(
  businessId: number, actorUserId: number, entryId: number,
  to: "approved" | "payable" | "paid" | "reversed",
  reason?: string, allowedLocations?: readonly number[] | null, dueOn?: string,
) {
  return db.transaction((tx) => transitionEntryInTx(tx, businessId, actorUserId, entryId, to, reason, allowedLocations, dueOn));
}

export async function transitionEntryInTx(
  tx: Tx, businessId: number, actorUserId: number, entryId: number,
  to: "approved" | "payable" | "paid" | "reversed",
  reason?: string, allowedLocations?: readonly number[] | null, dueOn?: string,
) {
    const [row] = await tx.select({ entry: commissionEntries, locationId: sales.locationId })
      .from(commissionEntries).innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionEntries.id, entryId), eq(commissionEntries.businessId, businessId)))
      .for("update", { of: commissionEntries });
    if (!row) throw new NotFoundError("Commission entry not found.");
    const { entry, locationId } = row;
    if (allowedLocations && (locationId === null || !allowedLocations.includes(locationId))) {
      throw new ForbiddenError("You do not have access to this commission location.");
    }
    if (actorUserId === entry.salespersonUserId) throw new ForbiddenError("You cannot approve or settle your own commission.");
    if (entry.status === to) return entry;
    const isApproval = to === "approved" && entry.status === "pending";
    if (!isApproval && !(to === "payable" && entry.status === "approved")) {
      throw new ConflictError("Use a documented settlement to pay an entry. Existing earnings require an adjustment to reverse.");
    }
    await assertCommissionCanProgress(tx, businessId, entryId);
    const recognizedAmount = isApproval ? await accrueCommission(tx, entry, locationId, actorUserId) : entry.recognizedAmount;
    const [updated] = await tx.update(commissionEntries).set({
      status: to, reason: reason ?? entry.reason, updatedAt: new Date(), recognizedAmount,
      dueOn: dueOn ?? entry.dueOn,
    }).where(eq(commissionEntries.id, entryId)).returning();
    await recordAuditInTx(tx, { businessId, actorUserId, action: `commission.entry_${to}`,
      entityType: "commission_entry", entityId: entryId, beforeState: { status: entry.status },
      afterState: { status: to, recognizedAmount, dueOn },
    });
    if (isApproval) await notifyInTx(tx, {
      businessId, recipientUserId: entry.salespersonUserId, kind: "system",
      title: "Commission approved", body: "View your commission statement for details.",
      dedupeKey: `commission-approval:${entryId}`, dedupeWindow: "exact",
    }, false);
    return updated;
}

export function recordCommissionAdjustment(
  businessId: number, actorUserId: number, entryId: number, allowedLocations: number[] | null,
  input: { clientKey: string; reduction?: number | undefined; increase?: number | undefined; reason: string },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ entry: commissionEntries, locationId: sales.locationId })
      .from(commissionEntries).innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionEntries.id, entryId), eq(commissionEntries.businessId, businessId)))
      .for("update", { of: commissionEntries });
    if (!row) throw new NotFoundError("Commission entry not found.");
    const { entry, locationId } = row;
    if (allowedLocations && (locationId === null || !allowedLocations.includes(locationId))) {
      throw new ForbiddenError("You do not have access to this commission location.");
    }
    if (entry.salespersonUserId === actorUserId) throw new ForbiddenError("You cannot adjust your own commission.");
    if (entry.amount <= 0 || entry.originalEntryId !== null) throw new ConflictError("Adjust an original earning.");
    if (input.increase !== undefined) {
      const eventKey = `manual-credit:${entry.id}:${input.clientKey}`;
      const [prior] = await tx.select().from(commissionEntries)
        .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.eventKey, eventKey)));
      if (prior) {
        if (prior.amount !== input.increase || prior.reason !== input.reason) throw new ConflictError("Adjustment details differ from the original.");
        return prior;
      }
      const [credit] = await tx.insert(commissionEntries).values({
        businessId, saleId: entry.saleId, salespersonUserId: entry.salespersonUserId, ruleId: entry.ruleId,
        ruleNameSnapshot: entry.ruleNameSnapshot, calcMethod: entry.calcMethod, rate: entry.rate, baseAmount: entry.baseAmount,
        amount: input.increase, status: "pending", correctionOfEntryId: entry.id, eventKey, reason: input.reason,
      }).returning();
      if (!credit) throw new Error("Commission credit insert returned no row.");
      await recordAuditInTx(tx, { businessId, actorUserId, locationId, action: "commission.adjustment_created",
        entityType: "commission_entry", entityId: credit.id, afterState: { entryId, increase: input.increase, reason: input.reason } });
      return credit;
    }
    const reduction = input.reduction ?? 0;
    const adjustmentKey = "manual:" + input.clientKey;
    const [prior] = await tx.select().from(commissionEntries).where(and(
      eq(commissionEntries.businessId, businessId), eq(commissionEntries.originalEntryId, entryId),
      eq(commissionEntries.adjustmentKey, adjustmentKey),
    ));
    if (prior) {
      if (prior.amount !== -reduction || prior.reason !== input.reason) {
        throw new ConflictError("Adjustment details differ from the original.");
      }
      return prior;
    }
    if (entry.status === "reversed" || reduction <= 0 || minor(reduction) > (await commissionBalanceInTx(tx, entry)).net) {
      throw new ConflictError("The adjustment exceeds this earning's remaining amount.");
    }
    const [adjustment] = await tx.insert(commissionEntries).values({
      businessId, saleId: entry.saleId, salespersonUserId: entry.salespersonUserId, ruleId: entry.ruleId,
      ruleNameSnapshot: entry.ruleNameSnapshot, calcMethod: entry.calcMethod, rate: entry.rate, baseAmount: entry.baseAmount,
      amount: -reduction, status: "reversed", originalEntryId: entry.id, adjustmentKey, reason: input.reason,
    }).returning();
    if (!adjustment) throw new Error("Commission adjustment insert returned no row.");
    if (entry.recognizedAmount !== null) await reduceCommissionLiability(tx, entry, adjustment);
    await recordAuditInTx(tx, { businessId, actorUserId, locationId, action: "commission.adjustment_created",
      entityType: "commission_entry", entityId: adjustment.id,
      afterState: { entryId, reduction, reason: input.reason },
    });
    return adjustment;
  });
}

export async function listEntries(
  businessId: number,
  filters: {
    status?: typeof commissionEntries.$inferSelect.status | undefined;
    userId?: number | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
    allowedLocations?: number[] | null | undefined;
    personal?: boolean | undefined;
    redactBasis?: boolean | undefined;
  },
) {
  const scoped = and(eq(commissionEntries.businessId, businessId),
    filters.userId === undefined ? undefined : eq(commissionEntries.salespersonUserId, filters.userId),
    filters.allowedLocations ? inArray(sales.locationId, filters.allowedLocations) : undefined);
  const saleJoin = and(eq(sales.id, commissionEntries.saleId), eq(sales.businessId, commissionEntries.businessId));
  const reductions = sql`COALESCE((SELECT SUM(a.liability_reduction) FROM commission_entries a
    WHERE a.business_id = ${commissionEntries.businessId} AND a.original_entry_id = ${commissionEntries.id}), 0)`;
  const paid = sql`COALESCE((SELECT SUM(p.amount-p.recovered_amount) FROM ${commissionSettlements} p
    WHERE p.business_id = ${commissionEntries.businessId} AND p.entry_id = ${commissionEntries.id} AND p.reversed_at IS NULL), 0)`;
  const reversalExpense = sql`COALESCE((SELECT SUM(p.reversal_expense_credit) FROM ${commissionSettlements} p
    WHERE p.business_id = ${commissionEntries.businessId} AND p.entry_id = ${commissionEntries.id}), 0)`;
  const payroll = sql`coalesce((select sum(pa.amount) from commission_payroll_allocations pa
    where pa.business_id=${commissionEntries.businessId} and pa.entry_id=${commissionEntries.id}
      and pa.approved_at is not null and pa.released_at is null), 0)`;
  const paidViaPayroll = sql`coalesce((select sum(pa.amount) from commission_payroll_allocations pa
    join payroll_records pr on pr.business_id=pa.business_id and pr.id=pa.payroll_record_id
    where pa.business_id=${commissionEntries.businessId} and pa.entry_id=${commissionEntries.id}
      and pa.approved_at is not null and pa.released_at is null
      and pr.net_amount <= (select coalesce(sum(pp.amount),0) from payroll_payments pp
        where pp.business_id=pa.business_id and pp.payroll_record_id=pr.id)), 0)`;
  const open = sql`greatest(0, coalesce(${commissionEntries.recognizedAmount}, 0) - ${reductions} - ${paid} - ${payroll} - ${reversalExpense})`;
  const netAward = sql`${commissionEntries.amount} + coalesce((select sum(a.amount) from commission_entries a
    where a.business_id=${commissionEntries.businessId} and a.original_entry_id=${commissionEntries.id}),0)`;
  const overpaid = sql`case when ${commissionEntries.amount} > 0 and ${commissionEntries.recognizedAmount} is not null
    then greatest(0, ${paid} + ${paidViaPayroll} - greatest(0, ${netAward})) else 0 end`;
  const rows = await db.select({
    id: commissionEntries.id, saleId: commissionEntries.saleId, locationId: sales.locationId,
    salespersonUserId: commissionEntries.salespersonUserId, salespersonName: users.fullName,
    ruleId: commissionEntries.ruleId, ruleName: commissionEntries.ruleNameSnapshot,
    calcMethod: commissionEntries.calcMethod, rate: commissionEntries.rate,
    amount: commissionEntries.amount, status: commissionEntries.status, refundId: commissionEntries.refundId,
    originalEntryId: commissionEntries.originalEntryId, reason: commissionEntries.reason,
    correctionOfEntryId: commissionEntries.correctionOfEntryId,
    legacyApproval: sql<boolean>`(${commissionEntries.recognizedAmount} IS NULL AND ${commissionEntries.status} IN ('approved','payable'))`,
    reviewHeld: sql<boolean>`EXISTS (SELECT 1 FROM commission_review_holds hold WHERE hold.business_id=${commissionEntries.businessId}
      AND hold.entry_id=${commissionEntries.id} AND hold.resolved_at IS NULL)`,
    dueOn: commissionEntries.dueOn, paidAt: commissionEntries.paidAt, createdAt: commissionEntries.createdAt,
    baseAmount: filters.personal || filters.redactBasis ? sql<null>`NULL` : commissionEntries.baseAmount,
    shareBps: sql<number | null>`(${commissionEntries.evidence}->>'shareBps')::integer`,
    outstanding: sql<string>`(${open})::text`, settled: sql<string>`(${paid}+${paidViaPayroll})::text`,
    overpaid: sql<string>`(${overpaid})::text`,
    payrollAllocated: sql<string>`(${payroll})::text`,
  }).from(commissionEntries).innerJoin(sales, saleJoin).innerJoin(users, eq(users.id, commissionEntries.salespersonUserId))
    .where(and(scoped, filters.status ? eq(commissionEntries.status, filters.status) : undefined))
    .orderBy(desc(commissionEntries.id)).limit(filters.limit ?? 50).offset(filters.offset ?? 0);

  const [totals] = await db.select({
    pending: sql<string>`COALESCE(SUM(greatest(0, ${netAward})) FILTER (WHERE ${commissionEntries.status} = 'pending'), 0)`,
    estimated: sql<string>`COALESCE(SUM(${commissionEntries.amount} + coalesce((
      SELECT sum(a.amount) FROM commission_entries a WHERE a.business_id=${commissionEntries.businessId}
        AND a.original_entry_id=${commissionEntries.id}), 0) - coalesce((
      SELECT sum(v.amount + coalesce((SELECT sum(va.amount) FROM commission_entries va
        WHERE va.business_id=v.business_id AND va.original_entry_id=v.id),0)) FROM commission_entries v
      WHERE v.business_id=${commissionEntries.businessId} AND v.correction_of_entry_id=${commissionEntries.id}
        AND v.event_key like 'vesting:%'),0))
      FILTER (WHERE ${commissionEntries.status} = 'calculated' AND coalesce(${commissionEntries.evidence}->>'fulfillmentCostConfirmed','false')='false'), 0)`,
    approved: sql<string>`COALESCE(SUM(${open}), 0)`,
    paid: sql<string>`COALESCE(SUM(CASE WHEN ${commissionEntries.status} = 'paid'
      AND ${commissionEntries.recognizedAmount} IS NULL THEN ${commissionEntries.amount} ELSE ${paid} + ${paidViaPayroll} END), 0)`,
    reversed: sql<string>`COALESCE(SUM(${commissionEntries.amount}) FILTER (WHERE ${commissionEntries.status} = 'reversed' AND ${commissionEntries.amount} < 0), 0)`,
    overpaid: sql<string>`COALESCE(SUM(${overpaid}), 0)`,
  }).from(commissionEntries).innerJoin(sales, saleJoin).where(scoped);
  return { rows, totals: {
    pending: Number(totals?.pending ?? 0), estimated: Number(totals?.estimated ?? 0), approved: Number(totals?.approved ?? 0),
    paid: Number(totals?.paid ?? 0), reversed: Number(totals?.reversed ?? 0), overpaid: Number(totals?.overpaid ?? 0),
  } };
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

export async function setTarget(
  businessId: number,
  actorUserId: number,
  input: {
    userId: number;
    periodType: "daily" | "weekly" | "monthly" | "quarterly" | "yearly" | "custom";
    periodStart: string;
    periodEnd: string;
    targetAmount: number;
    metric?: SalesTargetMetric | undefined;
    scope?: SalesTargetScope | undefined;
  },
) {
  if (input.targetAmount < 0) {
    throw new BadRequestError("Target amount cannot be negative.");
  }
  if (input.periodStart > input.periodEnd) {
    throw new BadRequestError("The period ends before it starts.");
  }
  await assertBusinessMember(db, businessId, input.userId);
  const metric = input.metric ?? "revenue";
  const scope = { ...input.scope };
  if (scope.memberUserIds) {
    scope.memberUserIds = [...new Set(scope.memberUserIds)].sort((a, b) => a - b);
    const matching = await db.select({ id: businessMemberships.id }).from(businessMemberships)
      .where(and(eq(businessMemberships.businessId, businessId), inArray(businessMemberships.userId, scope.memberUserIds)));
    if (matching.length !== scope.memberUserIds.length || !matching.length) throw new BadRequestError("Select members from this business for the team target.");
  }
  if (scope.branchWide && (!scope.locationId || scope.memberUserIds)) throw new BadRequestError("Select a location for a branch target or choose individual team members.");
  if ((scope.productId || scope.categoryId || scope.brandId) && ["collections", "customer_acquisition", "customer_retention"].includes(metric)) {
    throw new BadRequestError("Collection and customer targets are scoped by location and employees.");
  }
  const selections = await Promise.all([
    scope.locationId ? db.select({ id: locations.id }).from(locations).where(and(eq(locations.businessId, businessId), eq(locations.id, scope.locationId))) : null,
    scope.productId ? db.select({ id: products.id }).from(products).where(and(eq(products.businessId, businessId), eq(products.id, scope.productId))) : null,
    scope.categoryId ? db.select({ id: categories.id }).from(categories).where(and(eq(categories.businessId, businessId), eq(categories.id, scope.categoryId))) : null,
    scope.brandId ? db.select({ id: brands.id }).from(brands).where(and(eq(brands.businessId, businessId), eq(brands.id, scope.brandId))) : null,
  ]);
  if (selections.some((rows) => rows !== null && !rows.length)) throw new BadRequestError("Select a location and catalog scope from this business.");
  const [row] = await db
    .insert(salesTargets)
    .values({
      businessId,
      userId: input.userId,
      periodType: input.periodType,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      targetAmount: input.targetAmount,
      metric,
      targetScope: scope,
      createdBy: actorUserId,
    })
    .onConflictDoUpdate({
      target: [
        salesTargets.businessId,
        salesTargets.userId,
        salesTargets.periodStart,
        salesTargets.periodEnd,
        salesTargets.metric,
        salesTargets.targetScope,
      ],
      set: {
        periodType: input.periodType,
        targetAmount: input.targetAmount,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("Target upsert returned no row.");
  recordAudit({
    businessId,
    actorUserId,
    action: "target.saved",
    entityType: "sales_target",
    entityId: row.id,
    afterState: {
      userId: input.userId,
      targetAmount: input.targetAmount,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      metric,
      scope,
    },
  });
  return row;
}

export async function listTargets(businessId: number, userId?: number, canSeeProfit = true, overlap?: { from: string; to: string }) {
  return db
    .select({
      id: salesTargets.id,
      userId: salesTargets.userId,
      userName: users.fullName,
      periodType: salesTargets.periodType,
      periodStart: salesTargets.periodStart,
      periodEnd: salesTargets.periodEnd,
      targetAmount: salesTargets.targetAmount,
      metric: salesTargets.metric,
      scope: salesTargets.targetScope,
    })
    .from(salesTargets)
    .innerJoin(users, eq(users.id, salesTargets.userId))
    .where(and(eq(salesTargets.businessId, businessId), userId === undefined ? undefined : eq(salesTargets.userId, userId),
      canSeeProfit ? undefined : sql`${salesTargets.metric} <> 'gross_profit'`,
      overlap ? sql`${salesTargets.periodStart} <= ${overlap.to}::date AND ${salesTargets.periodEnd} >= ${overlap.from}::date` : undefined))
    .orderBy(desc(salesTargets.periodEnd));
}

export function attributedSales(businessId: number, allowedLocations: number[] | null, from?: string, to?: string, userId?: number, catalog?: SalesTargetScope) {
  const catalogFilter = Boolean(catalog?.productId || catalog?.categoryId || catalog?.brandId);
  return sql`
    WITH scoped_sales AS MATERIALIZED (
      SELECT s.id, s.business_id, s.salesperson_user_id, s.commission_attribution, s.discount, s.final_total, s.vat, s.delivery_fee,
        ((s.purchase_date AT TIME ZONE 'UTC') AT TIME ZONE b.timezone)::date AS local_day
      FROM sales s JOIN businesses b ON b.id = s.business_id
      WHERE s.business_id = ${businessId} AND s.status IN ('completed', 'refunded')
        AND (s.salesperson_user_id IS NOT NULL OR s.commission_attribution IS NOT NULL)
        AND (${allowedLocations === null ? sql`true` : inArray(sql`s.location_id`, allowedLocations)})
        AND ${from && to ? sql`s.purchase_date >= ((${from}::date::timestamp AT TIME ZONE b.timezone) AT TIME ZONE 'UTC')
          AND s.purchase_date < (((${to}::date + 1)::timestamp AT TIME ZONE b.timezone) AT TIME ZONE 'UTC')`
          : sql`s.purchase_date >= coalesce((SELECT min(t.period_start) FROM sales_targets t WHERE t.business_id=s.business_id)::timestamp - interval '1 day', 'infinity'::timestamp)
             AND s.purchase_date < coalesce((SELECT max(t.period_end) FROM sales_targets t WHERE t.business_id=s.business_id)::timestamp + interval '2 days', '-infinity'::timestamp)`}
    ), return_totals AS (
      SELECT r.sale_id,sum(r.refund_total) AS refunded FROM sale_refunds r
      JOIN scoped_sales s ON s.id=r.sale_id AND s.business_id=r.business_id GROUP BY r.sale_id
    ), item_returns AS (
      SELECT r.sale_id,ri.sale_item_id,sum(ri.quantity)::numeric AS quantity
      FROM sale_refunds r JOIN scoped_sales s ON s.id=r.sale_id AND s.business_id=r.business_id
      JOIN sale_refund_items ri ON ri.business_id=r.business_id AND ri.refund_id=r.id GROUP BY r.sale_id,ri.sale_item_id
    ), charge_totals AS (
      SELECT c.sale_id,sum(c.amount) AS amount FROM sale_charges c
      JOIN scoped_sales s ON s.id=c.sale_id AND s.business_id=c.business_id GROUP BY c.sale_id
    ), line_basis AS MATERIALIZED (
      SELECT i.id,i.sale_id,i.quantity,i.discount,i.commission_revenue,i.commission_cost,i.commission_user_id,
        greatest(0,1-coalesce(r.quantity/nullif(i.quantity::numeric,0),0)) AS fraction
      FROM sale_items i JOIN scoped_sales s ON s.id=i.sale_id AND s.business_id=i.business_id
      LEFT JOIN item_returns r ON r.sale_id=i.sale_id AND r.sale_item_id=i.id
      ${catalogFilter ? sql`JOIN product_variants variant ON variant.id=i.variant_id AND variant.business_id=i.business_id
        JOIN products product ON product.id=variant.product_id AND product.business_id=i.business_id
        WHERE (${catalog?.productId ? sql`product.id=${catalog.productId}` : sql`true`})
          AND (${catalog?.categoryId ? sql`product.category_id=${catalog.categoryId}` : sql`true`})
          AND (${catalog?.brandId ? sql`product.brand_id=${catalog.brandId}` : sql`true`})` : sql``}
    ), basis AS MATERIALIZED (
      SELECT s.id, s.local_day, s.discount,
        CASE WHEN count(i.id) > 0 AND bool_and(i.commission_revenue IS NOT NULL) THEN sum(i.commission_revenue * i.fraction)
          ELSE ${catalogFilter ? sql`0` : sql`greatest(0, coalesce(s.final_total, 0) - coalesce(s.vat, 0) - coalesce(s.delivery_fee, 0)
            - coalesce(charges.amount,0))
            * CASE WHEN s.final_total > 0 THEN greatest(0, 1 - coalesce(returns.refunded,0)/s.final_total) ELSE 0 END`}
        END AS revenue,
        CASE WHEN count(i.id) > 0 AND bool_and(i.commission_cost IS NOT NULL AND i.commission_revenue IS NOT NULL)
          THEN sum((i.commission_revenue - i.commission_cost) * i.fraction) END AS gross_profit,
        coalesce(sum(i.quantity::numeric * i.fraction),0) AS units,
        coalesce(bool_or(i.fraction < 1), false) AS had_refund,
        bool_or(i.commission_user_id IS NOT NULL) AS has_line_override
      FROM scoped_sales s LEFT JOIN line_basis i ON i.sale_id=s.id
      LEFT JOIN return_totals returns ON returns.sale_id=s.id LEFT JOIN charge_totals charges ON charges.sale_id=s.id
      GROUP BY s.id, s.local_day, s.discount, s.final_total, s.vat, s.delivery_fee, charges.amount, returns.refunded
    ), attributed AS (
      SELECT b.*, staff."userId" AS user_id, staff."shareBps" / 10000::numeric AS share
      FROM basis b JOIN scoped_sales s ON s.id = b.id
      CROSS JOIN LATERAL jsonb_to_recordset(coalesce(s.commission_attribution,
        CASE WHEN s.salesperson_user_id IS NOT NULL THEN jsonb_build_array(
          jsonb_build_object('userId', s.salesperson_user_id, 'shareBps', 10000)) ELSE '[]'::jsonb END
      )) AS staff("userId" int, "shareBps" int)
      WHERE NOT b.has_line_override AND ${userId === undefined ? sql`true` : sql`staff."userId" = ${userId}`}
      UNION ALL
      SELECT b.id, b.local_day, sum(i.discount * staff."shareBps" / 10000::numeric),
        coalesce(sum(i.commission_revenue * i.fraction * staff."shareBps" / 10000::numeric),0),
        CASE WHEN bool_and(i.commission_cost IS NOT NULL AND i.commission_revenue IS NOT NULL)
          THEN sum((i.commission_revenue-i.commission_cost) * i.fraction * staff."shareBps" / 10000::numeric) END,
        sum(i.quantity::numeric * i.fraction * staff."shareBps" / 10000::numeric),
        bool_or(i.fraction < 1), true, staff."userId", 1::numeric
      FROM basis b JOIN scoped_sales s ON s.id=b.id
      JOIN line_basis i ON i.sale_id=s.id
      CROSS JOIN LATERAL jsonb_to_recordset(
        CASE WHEN i.commission_user_id IS NOT NULL THEN jsonb_build_array(
          jsonb_build_object('userId', i.commission_user_id, 'shareBps', 10000))
          ELSE coalesce(s.commission_attribution, '[]'::jsonb) END
      ) AS staff("userId" int, "shareBps" int)
      WHERE b.has_line_override AND ${userId === undefined ? sql`true` : sql`staff."userId" = ${userId}`}
      GROUP BY b.id, b.local_day, staff."userId"
    )`;
}

export async function getTargetAchievements(businessId: number, allowedLocations: number[] | null, userId?: number, canSeeProfit = true,
  overlap?: { from: string; to: string }) {
  const [targets, today, timezone] = await Promise.all([listTargets(businessId, userId, canSeeProfit, overlap),
    todayForBusiness(db, businessId), getBusinessTimezone(db, businessId)]);
  const visible = targets.filter((target) => !target.scope.locationId || allowedLocations === null || allowedLocations.includes(target.scope.locationId)).slice(0, 200);
  const simple = visible.filter((target) => target.metric === "revenue" && Object.keys(target.scope).length === 0);
  const { rows } = simple.length ? await db.execute<{ id: number; actual: string }>(sql`
    ${attributedSales(businessId, allowedLocations, undefined, undefined, userId)}
    SELECT t.id, round(coalesce(sum(s.revenue*s.share),0),2)::text AS actual
    FROM sales_targets t LEFT JOIN attributed s ON s.user_id=t.user_id AND s.local_day BETWEEN t.period_start AND least(t.period_end,${today}::date)
    WHERE t.business_id=${businessId} AND ${inArray(sql`t.id`, simple.map((target) => target.id))} GROUP BY t.id
  `) : { rows: [] };
  const actuals = new Map(rows.map((row) => [row.id, Number(row.actual)]));
  const achievements = [];
  for (const target of visible) {
    const scope = target.scope;
    let actualAmount: number | null = actuals.get(target.id) ?? 0;
    if (!actuals.has(target.id) && target.periodStart <= today) {
      const to = target.periodEnd < today ? target.periodEnd : today;
      const branches = scope.locationId ? [scope.locationId] : allowedLocations;
      const members = scope.branchWide ? null : scope.memberUserIds ?? [target.userId];
      const actual = target.metric === "collections" ? await db.execute<{ actual: string }>(sql`
        SELECT coalesce(round(sum(p.amount),2),0)::text AS actual FROM audit_log audit
        JOIN sale_payments p ON p.id=audit.entity_id AND p.business_id=audit.business_id
        JOIN sales invoice ON invoice.id=p.sale_id AND invoice.business_id=p.business_id
        WHERE audit.business_id=${businessId} AND audit.action='sale.due_payment_recorded' AND audit.entity_type='sale_payment'
          AND invoice.status IN ('completed','refunded') AND (audit.created_at AT TIME ZONE ${timezone})::date BETWEEN ${target.periodStart}::date AND ${to}::date
          AND (${members === null ? sql`true` : inArray(sql`audit.actor_user_id`, members)})
          AND (${branches === null ? sql`true` : inArray(sql`invoice.location_id`, branches)})
      `) : target.metric === "customer_acquisition" || target.metric === "customer_retention" ? await db.execute<{ actual: string }>(sql`
        ${attributedSales(businessId, branches, target.periodStart, to)}, identified AS (
          SELECT DISTINCT ${attributedCustomerSql} AS customer_id,s.created_at,s.id
          FROM attributed a JOIN sales s ON s.id=a.id AND s.business_id=${businessId} ${identityJoinsSql}
          WHERE a.revenue>0 AND (${members === null ? sql`true` : inArray(sql`a.user_id`, members)})
        ) SELECT count(DISTINCT eligible.customer_id)::text AS actual FROM identified eligible
          WHERE eligible.customer_id IS NOT NULL AND (EXISTS (
            SELECT 1 FROM sales s ${identityJoinsSql} WHERE s.business_id=${businessId} AND s.status IN ('completed','refunded')
              AND s.final_total>0 AND (s.created_at,s.id)<(eligible.created_at,eligible.id) AND ${attributedCustomerSql}=eligible.customer_id
          )) = ${target.metric === "customer_retention"}
      `) : await db.execute<{ actual: string | null }>(sql`
        ${attributedSales(businessId, branches, target.periodStart, to, undefined, scope)}
        SELECT (${target.metric === "gross_profit" ? sql`CASE WHEN count(*)=0 OR bool_and(gross_profit IS NOT NULL) THEN coalesce(round(sum(gross_profit*share),2),0) END`
          : target.metric === "quantity" ? sql`coalesce(round(sum(units*share),2),0)`
            : target.metric === "transactions" ? sql`count(DISTINCT id) FILTER (WHERE revenue>0)`
              : target.metric === "average_order_value" ? sql`coalesce(round(sum(revenue*share)/nullif(count(DISTINCT id) FILTER (WHERE revenue>0),0),2),0)`
                : sql`coalesce(round(sum(revenue*share),2),0)`})::text AS actual
        FROM attributed WHERE ${members === null ? sql`true` : inArray(sql`user_id`, members)}
      `);
      actualAmount = actual.rows[0]?.actual == null ? null : Number(actual.rows[0].actual);
    }
    const targetAmount = Number(target.targetAmount);
    const totalDays = (Date.parse(target.periodEnd) - Date.parse(target.periodStart)) / 86_400_000 + 1;
    const elapsedDays = Math.min(totalDays, Math.max(0, (Date.parse(today) - Date.parse(target.periodStart)) / 86_400_000 + 1));
    const remainingDays = totalDays - elapsedDays;
    const remainingAmount = actualAmount === null ? null : roundMoney(Math.max(0, targetAmount - actualAmount));
    achievements.push({ ...target, targetAmount, actualAmount, remainingAmount, elapsedDays, remainingDays,
      achievementPercent: actualAmount !== null && targetAmount > 0 ? roundMoney(actualAmount / targetAmount * 100) : null,
      expectedProgress: roundMoney(targetAmount * elapsedDays / totalDays),
      requiredPerDay: remainingAmount !== null && remainingDays > 0 ? roundMoney(remainingAmount / remainingDays) : null,
      projectedAmount: actualAmount !== null && elapsedDays > 0 ? roundMoney(actualAmount * totalDays / elapsedDays) : null,
    });
  }
  return achievements;
}

export async function getSalespersonPerformance(
  businessId: number, allowedLocations: number[] | null, from: string, to: string, userId?: number, canSeeProfit = false, limit: number | null = 200,
) {
  const result = await db.execute<{ userId: number; userName: string; salesCount: string; netSales: string; grossProfit: string | null;
    discounts: string; refundedSales: string; commissionEarned: string; units: string; averageOrderValue: string | null; grossMarginPercent: string | null;
    profitAfterCommission: string | null; commissionRevenuePercent: string | null; commissionGrossProfitPercent: string | null }>(sql`
    ${attributedSales(businessId, allowedLocations, from, to, userId)}, period_earnings AS (
      SELECT e.sale_id, e.salesperson_user_id, sum(e.amount) AS amount FROM commission_entries e
      JOIN scoped_sales s ON s.id=e.sale_id AND s.business_id=e.business_id
      WHERE e.business_id=${businessId} AND e.status <> 'calculated'
        AND (e.status <> 'reversed' OR (e.amount < 0 AND NOT EXISTS (
          SELECT 1 FROM commission_entries original WHERE original.business_id=e.business_id
            AND original.id=e.original_entry_id AND original.status='calculated'
        )))
      GROUP BY e.sale_id,e.salesperson_user_id
    )
    SELECT a.user_id AS "userId", u.full_name AS "userName", count(*)::text AS "salesCount",
      round(sum(a.revenue * a.share), 2)::text AS "netSales",
      ${canSeeProfit ? sql`CASE WHEN bool_and(a.gross_profit IS NOT NULL)
        THEN round(sum(a.gross_profit * a.share),2)::text END` : sql`NULL`} AS "grossProfit",
      round(sum(a.discount * a.share),2)::text AS "discounts",
      count(*) FILTER (WHERE a.had_refund)::text AS "refundedSales",
      coalesce(sum(c.amount),0)::text AS "commissionEarned",
      round(sum(a.units*a.share),2)::text AS units,
      round(sum(a.revenue*a.share)/nullif(count(*) FILTER (WHERE a.revenue>0),0),2)::text AS "averageOrderValue",
      round(100*coalesce(sum(c.amount),0)/nullif(sum(a.revenue*a.share),0),2)::text AS "commissionRevenuePercent",
      ${canSeeProfit ? sql`CASE WHEN bool_and(a.gross_profit IS NOT NULL) THEN
        round(100*sum(a.gross_profit*a.share)/nullif(sum(a.revenue*a.share),0),2)::text END` : sql`NULL`} AS "grossMarginPercent",
      ${canSeeProfit ? sql`CASE WHEN bool_and(a.gross_profit IS NOT NULL) THEN
        round(sum(a.gross_profit*a.share)-coalesce(sum(c.amount),0),2)::text END` : sql`NULL`} AS "profitAfterCommission",
      ${canSeeProfit ? sql`CASE WHEN bool_and(a.gross_profit IS NOT NULL) AND sum(a.gross_profit*a.share)>0 THEN
        round(100*coalesce(sum(c.amount),0)/sum(a.gross_profit*a.share),2)::text END` : sql`NULL`} AS "commissionGrossProfitPercent"
    FROM attributed a JOIN users u ON u.id=a.user_id
    LEFT JOIN period_earnings c ON c.sale_id=a.id AND c.salesperson_user_id=a.user_id
    GROUP BY a.user_id, u.full_name ORDER BY sum(a.revenue * a.share) DESC, a.user_id ${limit === null ? sql`` : sql`LIMIT ${limit}`}`);
  return result.rows;
}

// Reassign the salesperson on a completed sale (audit-trailed).
export async function reassignSalesperson(
  businessId: number,
  actorUserId: number,
  saleId: number,
  newSalespersonUserId: number | null,
  allowedLocations: number[] | null,
  reason: string,
): Promise<void> {
  return db.transaction(async (tx) => {
    const [sale] = await tx
      .select({
        id: sales.id,
        salespersonUserId: sales.salespersonUserId,
        locationId: sales.locationId,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new NotFoundError("Sale not found.");
    if (allowedLocations && (sale.locationId === null || !allowedLocations.includes(sale.locationId))) {
      throw new ForbiddenError("You do not have access to this sale location.");
    }
    if (newSalespersonUserId === actorUserId) throw new ForbiddenError("You cannot reassign a historical sale to yourself.");
    const [earning] = await tx.select({ id: commissionEntries.id }).from(commissionEntries).where(and(
      eq(commissionEntries.businessId, businessId), eq(commissionEntries.saleId, saleId),
    )).limit(1);
    const [line] = await tx.select({ id: saleItems.id }).from(saleItems).where(and(
      eq(saleItems.businessId, businessId), eq(saleItems.saleId, saleId),
      sql`${saleItems.commissionUserId} IS NOT NULL`,
    )).limit(1);
    if (earning || line) throw new ConflictError("Attribution is locked because this sale has commission history or item assignments.");
    const attribution = await resolveCommissionAttribution(tx, businessId, sale.locationId,
      newSalespersonUserId === null ? [] : [{ userId: newSalespersonUserId, shareBps: 10_000 }]);
    const old = sale.salespersonUserId;
    await tx.update(sales).set({
      salespersonUserId: newSalespersonUserId, commissionAttribution: attribution,
      salespersonAssignedAt: new Date(), salespersonAssignedBy: actorUserId,
    }).where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "sale.salesperson_reassigned",
      entityType: "sale",
      entityId: saleId,
      beforeState: { salespersonUserId: old },
      afterState: { salespersonUserId: newSalespersonUserId },
      metadata: { reason },
    });
  });
}
