import assert from "node:assert/strict";
import { test } from "node:test";
import { buildScenarios, groupPurchaseLines, type OrderChoice } from "./purchasePlanning.calculations.js";
import { approvalInput, draftInput } from "./purchasePlanning.schema.js";

function line(variantId: number, overrides: Partial<OrderChoice> = {}): OrderChoice {
  return {
    variantId, supplierId: 1, supplierName: "Local supplier", unitPrice: 25, quantity: 2,
    minimumOrderValue: null, targetOrderValue: null, estimatedArrival: "2026-12-10",
    daysToStockout: 4, urgency: "critical", ...overrides,
  };
}

test("uses the normal purchase line rounding and groups orders by supplier", () => {
  const groups = groupPurchaseLines([
    line(1, { quantity: 0.335, unitPrice: 2 }),
    line(2, { quantity: 0.335, unitPrice: 2, estimatedArrival: "2026-12-13" }),
    line(3, { supplierId: 2, minimumOrderValue: 60 }),
  ]);
  assert.equal(groups[0]!.total, 1.34);
  assert.equal(groups[0]!.estimatedArrival, "2026-12-13");
  assert.equal(groups[1]!.meetsMinimum, false);
});

test("uses a budget only for whole recommendations and can bundle toward a supplier minimum", () => {
  const scenarios = buildScenarios([
    line(1, { minimumOrderValue: 100, daysToStockout: 2 }),
    line(2, { minimumOrderValue: 100, daysToStockout: 5, urgency: "medium" }),
    line(3, { supplierId: 2, unitPrice: 30, daysToStockout: 3, urgency: "high" }),
  ], 110);
  const budget = scenarios.find(({ name }) => name === "budget")!;
  assert.deepEqual(budget.selected.map(({ variantId }) => variantId), [1, 2]);
  assert.equal(budget.total, 100);
  assert.equal(budget.remainingBudget, 10);
  assert.equal(budget.deferredStockoutRisks, 1);
  assert.deepEqual(scenarios.find(({ name }) => name === "priority")!.selected.map(({ variantId }) => variantId), [3]);
});

test("defers an unaffordable supplier group and keeps the next eligible proposal", () => {
  const scenario = buildScenarios([
    line(1, { minimumOrderValue: 100 }), line(2, { supplierId: 2, urgency: "high", unitPrice: 19.99 }),
  ], 40).find(({ name }) => name === "budget")!;
  assert.deepEqual(scenario.selected.map(({ variantId }) => variantId), [2]);
  assert.equal(scenario.total, 39.98);
  assert.equal(scenario.remainingBudget, 0.02);
  assert.deepEqual(scenario.deferredVariantIds, [1]);
});

test("requires explicit approval, unique variants and purchase-compatible money and quantity", () => {
  const item = { variantId: 1, supplierId: 2, quantity: 1.005, unitPrice: 2.35 };
  assert.equal(draftInput.safeParse({ lines: [item], budget: 2.35 }).success, true);
  assert.equal(draftInput.safeParse({ lines: [item, item] }).success, false);
  assert.equal(draftInput.safeParse({ lines: [{ ...item, unitPrice: 2.355 }] }).success, false);
  assert.equal(approvalInput.safeParse({ draftToken: "token", approve: false }).success, false);
});

test("counts freight once and uses an affordable alternative when the recommended supplier exceeds the cap", () => {
  const preferred = line(1, { standardDeliveryFee: 60 });
  const alternate = line(1, { supplierId: 2, unitPrice: 23, standardDeliveryFee: 4 });
  const scenarios = buildScenarios([preferred], 50, [preferred, alternate]);
  const budget = scenarios.find(({ name }) => name === "budget")!;
  assert.equal(budget.selected[0]?.supplierId, 2);
  assert.equal(budget.total, 50);
  const group = groupPurchaseLines([
    line(1, { standardDeliveryFee: 30, freeDeliveryMinimum: 100 }),
    line(2, { standardDeliveryFee: 30, freeDeliveryMinimum: 100 }),
  ])[0]!;
  assert.equal(group.merchandise, 100);
  assert.equal(group.freight, 0);
  assert.equal(group.total, 100);
});
