import type { VerificationResult } from "../../services/payments/provider.js";
import type { ChangePlanInput } from "./subscriptions.validation.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";

type Terms = NonNullable<ChangePlanInput["quote"]> & {
  isActive: boolean;
  slug: string;
};
export function validateCustomerPlan(
  plan: Terms,
  trialSlug: string,
  quote?: ChangePlanInput["quote"],
) {
  // The existing invoice service settles in BDT. Route other currencies to support.
  if (!plan.isActive || plan.slug === "test-plan" || plan.slug === trialSlug || plan.currency !== "BDT") {
    throw new BadRequestError(
      "Choose an active billing plan or contact support.",
    );
  }
  if (
    quote &&
    (quote.interval !== plan.interval ||
      quote.currency !== plan.currency ||
      quote.price !== plan.price)
  ) {
    throw new ConflictError(
      "The plan has changed. Review current pricing before continuing.",
    );
  }
}
export function matchesGatewayInvoice(
  verification: VerificationResult,
  payment: { amount: number; currency: string; idempotencyKey: string | null },
) {
  return (
    verification.valid &&
    verification.amount !== null &&
    Number.isFinite(verification.amount) &&
    Math.abs(verification.amount - payment.amount) < 0.001 &&
    payment.currency === verification.currency &&
    !!payment.idempotencyKey &&
    verification.raw.tran_id === payment.idempotencyKey
  );
}
