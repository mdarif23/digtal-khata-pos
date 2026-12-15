import { ConflictError, ForbiddenError } from "../../utils/handleError.js";

export const caseStatuses = ["open", "under_review", "escalated", "closed"] as const;
export type CaseStatus = (typeof caseStatuses)[number];

export const casePriorities = ["low", "normal", "high", "critical"] as const;

export const caseCategories = [
  "cash_shortage", "inventory_shrinkage", "damage", "expiry", "payment_discrepancy",
  "supplier_discrepancy", "customer_credit_loss", "unauthorized_discount", "refund_loss",
  "delivery_loss", "other",
] as const;

export const caseOutcomes = [
  "operational_error", "counting_error", "accounting_discrepancy", "authorized_exception",
  "policy_violation", "confirmed_fraud", "insufficient_evidence", "false_positive", "other",
] as const;
export type CaseOutcome = (typeof caseOutcomes)[number];

export type CaseTransition =
  | { action: "review" | "escalate" | "reopen" }
  | { action: "close"; outcome: CaseOutcome };

const activeTransitions = {
  open: ["review", "escalate"],
  under_review: ["escalate", "close"],
  escalated: ["review", "close"],
  closed: ["reopen"],
} as const satisfies Record<CaseStatus, readonly CaseTransition["action"][]>;

const nextStatuses = {
  review: "under_review",
  escalate: "escalated",
  close: "closed",
  reopen: "under_review",
} as const satisfies Record<CaseTransition["action"], CaseStatus>;

export function resolveCaseTransition(
  status: CaseStatus,
  change: CaseTransition,
  authorizedFraudDecision: boolean,
): { status: CaseStatus; outcome: CaseOutcome | null } {
  const allowed: readonly CaseTransition["action"][] = activeTransitions[status];
  if (!allowed.includes(change.action)) {
    throw new ConflictError("This action is unavailable in the current case status.", "CASE_STATUS_CONFLICT");
  }
  const outcome = change.action === "close" ? change.outcome : null;
  if (outcome === "confirmed_fraud" && !authorizedFraudDecision) {
    throw new ForbiddenError("Confirmed fraud requires an authorized human decision.");
  }
  return { status: nextStatuses[change.action], outcome };
}
