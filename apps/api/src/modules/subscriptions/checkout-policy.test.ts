import { it } from "node:test";
import assert from "node:assert/strict";
import {
  matchesGatewayInvoice,
  validateCustomerPlan,
} from "./checkout-policy.js";
import { changePlanSchema } from "./subscriptions.validation.js";
const plan = {
  slug: "example",
  interval: "yearly" as const,
  currency: "BDT",
  price: 1200,
  isActive: true,
};
it("accepts existing ID-only clients and validates supplied quotes", () => {
  assert.ok(changePlanSchema.safeParse({ planId: 1 }).success);
  assert.ok(
    !changePlanSchema.safeParse({ planId: 1, quote: { price: 1200 } }).success,
  );
  assert.doesNotThrow(() => validateCustomerPlan(plan, "trial", plan));
  for (const patch of [
    { price: 15 },
    { interval: "monthly" as const },
    { currency: "USD" },
  ]) {
    assert.throws(() =>
      validateCustomerPlan(plan, "trial", { ...plan, ...patch }),
    );
  }
});
it("blocks inactive plans, billing currency mismatches and the signup trial", () => {
  for (const patch of [
    { isActive: false },
    { currency: "USD" },
    { slug: "trial" },
    { slug: "test-plan" },
  ]) {
    assert.throws(() => validateCustomerPlan({ ...plan, ...patch }, "trial"));
  }
});
it("requires validated live provider terms for the same invoice", () => {
  const payment = { amount: 10, currency: "BDT", idempotencyKey: "inv-42" };
  const result = {
    valid: true,
    status: "VALID",
    amount: 10,
    currency: "BDT",
    transactionId: "example",
    raw: { tran_id: "inv-42" },
  };
  assert.ok(matchesGatewayInvoice(result, payment));
  for (const patch of [
    { valid: false },
    { amount: null },
    { amount: 9 },
    { amount: NaN },
    { currency: "USD" },
    { raw: { tran_id: "inv-41" } },
  ]) {
    assert.equal(
      matchesGatewayInvoice({ ...result, ...patch }, payment),
      false,
    );
  }
});
