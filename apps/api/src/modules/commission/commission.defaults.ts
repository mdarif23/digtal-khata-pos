import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businesses, type CommissionRuleDefaults } from "../../db/schema/businesses.js";
import { recordAuditInTx } from "../../services/audit.js";
import { NotFoundError } from "../../utils/handleError.js";
import type { DbOrTx } from "../../services/ledger.js";
import type { CommissionRuleInput } from "./commission.service.js";

const limit = z.number().min(0).max(999_999_999).multipleOf(0.01).nullable();
export const commissionDefaultsSchema = z.object({
  calcMethod: z.enum(["percentage_of_sales", "percentage_of_profit", "percentage_of_contribution", "fixed_per_sale", "fixed_per_unit"]),
  rate: z.number().min(0).max(999_999_999).multipleOf(0.0001),
  draft: z.boolean(), stack: z.boolean(),
  eligibility: z.enum(["at_sale", "paid_at_checkout", "full_payment", "installments"]),
  minMarginPercent: z.number().min(0).max(100).nullable(), maxAmount: limit, monthlyLimit: limit,
}).refine((value) => !value.calcMethod.startsWith("percentage_") || value.rate <= 100, "Percentage rates cannot exceed 100.")
  .nullable();

export async function readCommissionDefaults(businessId: number, tx: DbOrTx = db) {
  const [business] = await tx.select({ defaults: businesses.commissionRuleDefaults }).from(businesses).where(eq(businesses.id, businessId));
  if (!business) throw new NotFoundError("Business not found.");
  return business.defaults;
}

export function saveCommissionDefaults(businessId: number, actorUserId: number, defaults: CommissionRuleDefaults | null) {
  return db.transaction(async (tx) => {
    const [business] = await tx.select({ defaults: businesses.commissionRuleDefaults })
      .from(businesses).where(eq(businesses.id, businessId)).for("update");
    if (!business) throw new NotFoundError("Business not found.");
    await tx.update(businesses).set({ commissionRuleDefaults: defaults }).where(eq(businesses.id, businessId));
    await recordAuditInTx(tx, { businessId, actorUserId, entityType: "business", entityId: businessId,
      action: "commission.rule_defaults_updated", beforeState: { defaults: business.defaults }, afterState: { defaults } });
    return defaults;
  });
}

export async function applyCommissionDefaults<T extends CommissionRuleInput>(businessId: number, input: T, tx: DbOrTx = db): Promise<T> {
  if (input.useBusinessDefaults === false || input.policy?.source === "due_collection") return input;
  const defaults = await readCommissionDefaults(businessId, tx);
  if (!defaults) return input;
  const policy = input.policy ?? {};
  const defaultEligibility = policy.paidAtCheckout === undefined && policy.deferUntilPaid === undefined
    && policy.earnByInstallment === undefined && !policy.clearanceActionId && !policy.customerOutcome && !policy.includeFulfillmentCosts
    ? { paidAtCheckout: defaults.eligibility === "paid_at_checkout", deferUntilPaid: defaults.eligibility === "full_payment",
      earnByInstallment: defaults.eligibility === "installments" } : {};
  return {
    ...input,
    draft: input.draft ?? defaults.draft,
    policy: {
      ...defaultEligibility, stack: defaults.stack,
      ...(defaults.minMarginPercent === null ? {} : { minMarginPercent: defaults.minMarginPercent }),
      ...(defaults.maxAmount === null ? {} : { maxAmount: defaults.maxAmount }),
      ...(defaults.monthlyLimit === null || policy.includeFulfillmentCosts ? {} : { monthlyLimit: defaults.monthlyLimit }),
      ...policy,
    },
  };
}
