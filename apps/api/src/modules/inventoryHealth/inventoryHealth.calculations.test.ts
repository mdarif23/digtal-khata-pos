import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateHealth, classifyMovement, costPercentage, formatCost, healthCalendar, type HealthFacts } from "./inventoryHealth.calculations.js";
import { defaultSettings, healthScopeQuery, settingsSchema } from "./inventoryHealth.validation.js";

const asOf = new Date("2026-12-09T18:10:00Z"); // December 10 in Dhaka
const age = healthCalendar(asOf, "Asia/Dhaka");
const daysAgo = (days: number) => new Date(asOf.getTime() - days * 86_400_000);
const facts: HealthFacts = {
  onHand: 100, onlineReserved: 0, cardReserved: 0, expired: 0, layerQuantity: 100,
  pricedQuantity: 100, pricedSellableQuantity: 100, knownCostMicros: "10000000000",
  knownSellableCostMicros: "10000000000", firstExposureAt: daysAgo(150), firstStockAt: daysAgo(150),
  firstSaleAt: daysAgo(120), lastSaleAt: daysAgo(100), netSalesQuantity: 0, uncertainSales: false,
};

function compute(overrides: Partial<HealthFacts> = {}) {
  const input = { ...facts, ...overrides };
  const metrics = calculateHealth(input, defaultSettings, age);
  return { ...metrics, ...classifyMovement(metrics, defaultSettings, input.uncertainSales) };
}

test("uses inclusive local calendar boundaries for movement", () => {
  for (const [days, classification] of [
    [29, "healthy"], [30, "slow_moving"], [59, "slow_moving"],
    [60, "at_risk"], [89, "at_risk"], [90, "dead_stock"],
  ] as const) {
    assert.equal(compute({ lastSaleAt: daysAgo(days) }).classification, classification);
  }
  assert.equal(compute({ lastSaleAt: new Date("2026-12-09T17:55:00Z") }).daysSinceLastSale, 1);
});

test("distinguishes new, never sold, transferred, and no sellable stock", () => {
  const noSales = { firstSaleAt: null, lastSaleAt: null };
  assert.equal(compute(noSales).classification, "never_sold");
  assert.equal(compute({ ...noSales, firstExposureAt: daysAgo(2), firstStockAt: daysAgo(2) }).classification, "new_product");
  assert.equal(compute({ ...noSales, firstExposureAt: daysAgo(2), firstStockAt: null }).classification, "insufficient_data");
  assert.equal(compute({ firstExposureAt: daysAgo(2), firstStockAt: daysAgo(2) }).classification, "dead_stock");
  assert.equal(compute({ onHand: 0, layerQuantity: 0 }).classification, "out_of_stock");
  assert.equal(compute({ expired: 100 }).classification, "out_of_stock");
  assert.equal(compute({ onlineReserved: 100 }).classification, "insufficient_data");
  assert.equal(compute({ uncertainSales: true }).classification, "insufficient_data");
});

test("values remaining stock at layer cost and allocates unassigned holds", () => {
  assert.equal(formatCost(compute().knownCost), "10000.00");
  const stock = compute({
    onHand: 30.5, layerQuantity: 30.5, pricedQuantity: 30.5, pricedSellableQuantity: 20.5,
    knownCostMicros: "3460000000", knownSellableCostMicros: "2460000000",
    expired: 10, onlineReserved: 3, cardReserved: 2.5,
  });
  assert.equal(stock.available, 15);
  assert.equal(formatCost(stock.availableCost), "1800.00");
  assert.equal(costPercentage(stock.availableCost, stock.knownCost), 52.02);
  const unpriced = compute({ layerQuantity: 80, pricedQuantity: 80, pricedSellableQuantity: 80 });
  assert.equal(unpriced.unpricedQuantity, 20);
  assert.equal(unpriced.mismatched, true);
  assert.equal(costPercentage(0n, 0n), null);
});

test("velocity uses observed days and coverage is absent for zero or unreliable demand", () => {
  const metrics = compute({ netSalesQuantity: 30 });
  assert.equal(metrics.velocity, 1);
  assert.equal(metrics.coverageDays, 100);
  assert.equal(compute().coverageDays, null);
  assert.equal(compute({ uncertainSales: true, netSalesQuantity: 30 }).velocity, null);
  assert.equal(compute({
    firstExposureAt: daysAgo(1), firstStockAt: daysAgo(1), firstSaleAt: daysAgo(0), lastSaleAt: daysAgo(0),
    netSalesQuantity: 3,
  }).velocity, 1.5);
});

test("validates thresholds and rejects ambiguous location parameters", () => {
  assert.equal(settingsSchema.safeParse({ ...defaultSettings, deadDays: 60 }).success, false);
  assert.equal(settingsSchema.safeParse({ ...defaultSettings, neverSoldDays: 29 }).success, false);
  assert.deepEqual(healthScopeQuery.parse({ locationId: "19" }), { locationId: 19 });
  assert.equal(healthScopeQuery.safeParse({ locationId: ["2", "5"] }).success, false);
});
