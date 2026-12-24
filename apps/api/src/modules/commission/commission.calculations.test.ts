import { strict as assert } from "node:assert";
import { test } from "node:test";
import { computeCommission, fractionOf } from "./commission.calculations.js";
import { calculateTierAmount } from "./commission.incentives.js";

const line = { saleItemId: 1, quantity: 24, revenue: "10000.00", cost: "7000.00" };

test("sales, gross profit, fixed sale and base-unit commissions match monetary examples", () => {
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 10_000).amount, 30_000n);
  assert.equal(computeCommission("percentage_of_profit", 10, [line], 10_000).amount, 30_000n);
  assert.equal(computeCommission("fixed_per_unit", 5, [line], 10_000).amount, 12_000n);
  assert.equal(computeCommission("fixed_per_sale", 20, [line], 10_000).amount, 2_000n);
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 7000).amount, 21_000n);
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 3000).amount, 9_000n);
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 10_000, { maxAmount: 250 }).amount, 25_000n);
});

test("missing costs and margin restrictions do not create inflated profit earnings", () => {
  assert.equal(computeCommission("percentage_of_profit", 10, [{ ...line, cost: null }], 10_000).amount, 0n);
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 10_000, { minMarginPercent: 31 }).amount, 0n);
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 10_000, { minMarginPercent: 30 }).amount, 30_000n);
  assert.equal(fractionOf(30_000n, 2, 10), 6_000n);
  assert.equal(fractionOf(30_000n, 11, 10), 30_000n);
});

test("one-cent rounding is distributed once across a shared component", () => {
  const first = computeCommission("fixed_per_sale", 0.01, [line], 5000, {}, 0);
  const second = computeCommission("fixed_per_sale", 0.01, [line], 5000, {}, 5000);
  assert.equal(first.amount + second.amount, 1n);
  assert.equal(computeCommission("percentage_of_sales", 3, [line], 5000, { maxAmount: 250 }).amount, 12_500n);
});

test("progressive and all-units tiers use different formulas and handle exact thresholds", () => {
  const tiers = [{ threshold: 0, rate: 2 }, { threshold: 100_000, rate: 3 }, { threshold: 200_000, rate: 5 }];
  assert.equal(calculateTierAmount(25_000_000n, "progressive", tiers), 750_000n);
  assert.equal(calculateTierAmount(25_000_000n, "all_units", tiers), 1_250_000n);
  assert.equal(calculateTierAmount(10_000_000n, "progressive", tiers), 200_000n);
  assert.equal(calculateTierAmount(10_000_000n, "all_units", tiers), 300_000n);
});
