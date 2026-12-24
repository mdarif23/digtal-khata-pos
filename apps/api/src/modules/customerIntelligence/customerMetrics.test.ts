import assert from "node:assert/strict";
import { test } from "node:test";
import { backtestCadence, buildCohorts, matchesSegment, purchaseCadence, rankScores, summarizePurchases, type Purchase } from "./customerMetrics.js";

const order = (day: string, overrides: Partial<Purchase> = {}): Purchase => ({
  id: 1, customerId: 1, day, channel: "pos", locationId: 1,
  countable: true, gross: 10_000, refund: 0, discount: 0, profit: 2_000, ...overrides,
});

test("partial refunds reduce net sales, fully refunded baskets leave the purchase count", () => {
  const result = summarizePurchases([
    order("2026-02-02"), order("2026-02-04", { refund: 500, profit: 1_500 }),
    order("2026-02-05", { refund: 10_000, profit: -8_000, countable: false }),
  ], "2026-02-10", 90);
  assert.equal(result.purchases, 2);
  assert.equal(result.netSales, 19_500);
  assert.equal(result.averageOrder, 9_750);
  assert.equal(result.grossProfit, -4_500);
  assert.equal(result.recency, 6);
  assert.equal(result.medianInterval, 2);
});

test("unknown cost stays unknown and repeat prediction requires distinct purchase dates", () => {
  const row = summarizePurchases([order("2026-02-02", { profit: null }), order("2026-02-02")], "2026-02-03", 90);
  assert.equal(row.grossProfit, null);
  assert.equal(row.medianInterval, null);
  assert.equal(row.window, null);
  assert.equal(row.next90DayRevenue, null);
});

test("walk-forward accuracy observes only dates before each prediction", () => {
  const dates = ["2026-01-01", "2026-01-11", "2026-01-21", "2026-01-31", "2026-02-10", "2026-03-01"];
  assert.deepEqual(purchaseCadence(dates.slice(0, 4)), {
    medianInterval: 10,
    window: { from: "2026-02-08", to: "2026-02-12", observations: 3 },
  });
  assert.deepEqual(backtestCadence(dates.map((date) => order(date))), { evaluated: 2, hits: 1, absoluteErrorDays: 9 });
});

test("RFM ties preserve identical scores and the cohort hides partial observation months", () => {
  assert.deepEqual(rankScores([10, 10, 20, 30, 40], Number), [1, 1, 3, 4, 5]);
  const cohorts = buildCohorts([
    [order("2026-01-02"), order("2026-02-01")],
    [order("2026-01-05"), order("2026-02-02", { countable: false })],
  ], "2026-03-04");
  assert.deepEqual(cohorts[0]?.retention.slice(0, 3), [1, 0.5, null]);
});

test("a missing recency cannot satisfy a maximum recency filter", () => {
  assert.equal(matchesSegment({ purchases: 0, recency: null, netSales: 0, segment: "" }, { maxRecency: 60 }), false);
});
