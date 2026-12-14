import { z } from "zod";

export const severities = ["info", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof severities)[number];
export const severityRank = (severity: Severity) => severities.indexOf(severity);
export const refundActions = ["sale.refund_item", "sale.refund_sale"] as const;

type RuleUnit = "BDT" | "units" | "percent";
type RuleDefinition = {
  name: string;
  category: string;
  unit: RuleUnit;
  threshold: number;
  severity: Severity;
  permission: string;
  review: string;
  limitation: string;
  version: number;
};
type EventDefinition = RuleDefinition & { actions: readonly string[]; metric: string; metricMode?: "absolute" | "sum"; metricExtra?: string;
  expectedField?: string; actualField?: string; baseline: number | null; financiallyValued: boolean };

export const eventRules = {
  cash_variance: { name: "Register cash variance", category: "Cash", unit: "BDT", threshold: 200, severity: "medium",
    permission: "cash_register.view", actions: ["register.closed"], metric: "difference", metricMode: "absolute",
    expectedField: "expectedCash", actualField: "countedCash", baseline: null, financiallyValued: true,
    review: "Compare the closing count with sales, cash refunds, and drawer movements.",
    limitation: "The difference reflects the recorded closing count. A later recount can change the reconciliation.", version: 1 },
  refund_exposure: { name: "Large recorded refund", category: "Sales", unit: "BDT", threshold: 5000, severity: "medium",
    permission: "sales.view", actions: refundActions, metric: "refundTotal", baseline: null, financiallyValued: true,
    review: "Compare the refund, the original sale, and the payout or receivable adjustment.",
    limitation: "Refund value can include a receivable adjustment and does not establish cash loss.", version: 1 },
  manual_discount: { name: "Large manual discount", category: "Sales", unit: "BDT", threshold: 1000, severity: "low",
    permission: "sales.view", actions: ["sale.create"], metric: "manualItemDiscount", metricMode: "sum", metricExtra: "manualCartDiscount",
    baseline: null, financiallyValued: true, review: "Check the sale lines and approved pricing or promotion terms.",
    limitation: "This uses only recorded manual discounts. Automated discounts and coupons are excluded.", version: 1 },
  stock_removal_cost: { name: "Large stock removal at cost", category: "Inventory", unit: "BDT", threshold: 5000, severity: "medium",
    permission: "products.view_cost", actions: ["stock.adjusted"], metric: "removedCost", baseline: null, financiallyValued: true,
    review: "Review the adjustment reason, supporting records, and affected inventory lots.",
    limitation: "The estimate uses the landed cost recorded for removed lots. Old adjustments without lot cost are excluded.", version: 1 },
  transfer_shortfall: { name: "Transfer closed short", category: "Inventory", unit: "units", threshold: 3, severity: "medium",
    permission: "inventory.transfer", actions: ["stock_transfer.received"], metric: "shortfall", baseline: 0, financiallyValued: false,
    review: "Compare dispatched quantities and the destination receipt. Check damaged and missing dispositions.",
    limitation: "Quantity is reported because these events do not contain a reliable monetary loss value.", version: 1 },
  expense_payment: { name: "Large expense payment", category: "Expenses", unit: "BDT", threshold: 10000, severity: "low",
    permission: "expenses.view", actions: ["expense.payment.record"], metric: "amount", baseline: null, financiallyValued: true,
    review: "Review the paid expense, its documentation, and the linked drawer or payment record.",
    limitation: "This covers settlements recorded after expense creation. Initial settlements use a separate audit event.", version: 1 },
  supplier_payment: { name: "Large supplier payment", category: "Purchases", unit: "BDT", threshold: 25000, severity: "low",
    permission: "suppliers.view_ledger", actions: ["purchase.payment_recorded"], metric: "amount", baseline: null, financiallyValued: true,
    review: "Compare the disbursement with the supplier invoice, purchase receipts, and payment evidence.",
    limitation: "This rule uses separately recorded purchase payments. Payments posted while receiving have a separate event.", version: 1 },
} as const satisfies Record<string, EventDefinition>;

export const refundRateRule = {
  name: "Branch refund rate", category: "Sales", unit: "percent", threshold: 10, severity: "medium", permission: "sales.view",
  review: "Review the branch's refund records and return policy. Check for promotions or servicing differences.",
  limitation: "The denominator is the branch's logged checkout cohort in the selected window. Only refunds in the same window and branch count.",
  version: 1,
} as const satisfies RuleDefinition;

const eventRuleKeys = Object.keys(eventRules) as [keyof typeof eventRules, ...(keyof typeof eventRules)[]];
export const ruleIds = [...eventRuleKeys, "branch_refund_rate"] as const;
export type RuleId = (typeof ruleIds)[number];
export const previewSettings = z.strictObject({
  ruleId: z.enum(ruleIds),
  threshold: z.number().positive().max(1_000_000_000),
  days: z.number().int().min(1).max(30).default(7),
  minimumSamples: z.number().int().min(1).max(100_000).default(30),
  includeApproved: z.boolean().default(true),
  locationId: z.number().int().positive().optional(),
}).refine((input) => input.ruleId !== "branch_refund_rate" || input.threshold <= 100, {
  path: ["threshold"], message: "A rate threshold cannot exceed 100 percent.",
});
export type PreviewSettings = z.infer<typeof previewSettings>;

export const storedRuleSettings = z.strictObject({
  threshold: z.number().positive().max(1_000_000_000),
  days: z.number().int().min(1).max(30),
  minimumSamples: z.number().int().min(1).max(100_000),
  includeApproved: z.boolean(),
  severity: z.enum(severities),
  cooldownMinutes: z.number().int().min(1).max(43_200),
  notify: z.boolean(),
});
export type StoredRuleSettings = z.infer<typeof storedRuleSettings>;

export function describeRule(ruleId: RuleId): RuleDefinition {
  return ruleId === "branch_refund_rate" ? refundRateRule : eventRules[ruleId];
}

export function listRuleDefinitions(canView: (permission: string) => boolean) {
  return ruleIds.flatMap((id) => {
    const { name, category, unit, threshold, severity, permission, version, limitation } = describeRule(id);
    return canView(permission) ? [{ id, name, category, unit, threshold, severity, version, limitation }] : [];
  });
}

export function prioritizeFinding(base: Severity, actual: number, threshold: number, approved: boolean) {
  const rank = severityRank(base);
  return !approved && actual >= threshold * 2 && rank < severityRank("high")
    ? { severity: severities[rank + 1]!, priorityReason: "The measured value reached twice the threshold and no approval was recorded." }
    : { severity: base, priorityReason: approved ? "A recorded approval is available for review." : "The measured value met the configured threshold." };
}

export function eventDefinition(ruleId: keyof typeof eventRules): EventDefinition {
  return eventRules[ruleId];
}
