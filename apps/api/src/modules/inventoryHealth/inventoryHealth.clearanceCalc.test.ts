import assert from "node:assert/strict";
import { test } from "node:test";
import { clearanceAmounts } from "./inventoryHealth.clearanceCalc.js";
import { allowedActionStatuses, effectiveActionStatus } from "./inventoryHealth.actionRules.js";

const input = { variantId: 1, locationId: 2, quantity: 50, adjustment: { type: "price" as const, value: 120 } };
const layer = { id: 3, quantity: 50, costMicros: "100000000" };

test("matches the ৳6,000 clearance example and isolates gross profit from inventory cost", () => {
  const quote = clearanceAmounts(input, 150, null, [], [layer], 0);
  assert.equal(quote.revenue, 6000);
  assert.equal(quote.costReleased, 5000);
  assert.equal(quote.grossProfit, 1000);
  assert.equal(quote.marginPercent, 16.67);
  assert.equal(quote.cashProceeds, 6000);
});

test("handles percentage and fixed unit discounts, taxes, and price floors", () => {
  const inclusive = [{ taxRateId: 1, name: "Inclusive VAT", rate: 20, isInclusive: true }];
  const price = clearanceAmounts({ ...input, adjustment: { type: "percentage", value: 20 }, manualVatPercent: 15 },
    150, 130, inclusive, [layer], 0);
  assert.equal(price.revenue, 5000);
  assert.equal(price.tax, 1000);
  assert.equal(price.cashProceeds, 6000);
  assert.equal(price.grossProfit, 0);
  assert.equal(price.belowMinimum, true);
  const fixed = clearanceAmounts({ ...input, adjustment: { type: "fixed", value: 60 }, manualVatPercent: 10 }, 150, null, [], [layer], 0);
  assert.equal(fixed.revenue, 4500);
  assert.equal(fixed.cashProceeds, 4950);
  assert.equal(fixed.belowCost, true);
});

test("estimates cost recovery and contribution only with explicit selling costs", () => {
  const quote = clearanceAmounts({ ...input, sellingCosts: { fixedTotal: 50, feePercent: 5 } }, 150, null, [], [layer], 0);
  assert.equal(quote.netUnitBreakEven, 100);
  assert.equal(quote.expectedRecovery, 120);
  assert.equal(quote.contribution, 650);
  assert.equal(quote.contributionNetUnitBreakEven, 106.32);
  assert.equal(clearanceAmounts(input, 150, null, [], [layer], 0).contribution, null);
});

test("removes committed units from the earliest layers and preserves fractional costing", () => {
  const quote = clearanceAmounts({ ...input, quantity: 2.5 }, 150, null, [], [
    { id: 4, quantity: 2, costMicros: "100000000" },
    { id: 5, quantity: 3, costMicros: "200000000" },
  ], 1);
  assert.deepEqual(quote.selected, [{ batchId: 4, quantity: 1 }, { batchId: 5, quantity: 1.5 }]);
  assert.equal(quote.costReleased, 400);
  assert.equal(quote.grossProfit, -100);
  assert.throws(() => clearanceAmounts(input, 150, null, [], [layer], 1), /exceeds/);
});

test("missing cost keeps proceeds and hides profit without treating missing cost as zero", () => {
  const quote = clearanceAmounts(input, 150, null, [], [{ ...layer, costMicros: null }], 0);
  assert.equal(quote.cashProceeds, 6000);
  assert.equal(quote.costReleased, null);
  assert.equal(quote.grossProfit, null);
  assert.equal(quote.marginPercent, null);
});

test("expired snoozes return to open and inactive recommendations cannot reopen", () => {
  const now = new Date("2026-12-09T00:00:00Z");
  assert.equal(effectiveActionStatus("snoozed", new Date("2026-12-08T12:00:00Z"), now), "open");
  assert.equal(effectiveActionStatus("snoozed", new Date("2026-12-10T12:00:00Z"), now), "snoozed");
  assert.deepEqual(allowedActionStatuses("dismissed", false), []);
  assert.deepEqual(allowedActionStatuses("dismissed", true), ["open"]);
});
