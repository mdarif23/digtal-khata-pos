import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateBaselines, dailyVelocity, prepareDemandDay } from "./demandAnalytics.calculations.js";
import type { DailyDemandEvidence } from "./demandAnalytics.calculations.js";

function day(overrides: Partial<DailyDemandEvidence> = {}) {
  return prepareDemandDay({
    day: "2026-12-01",
    grossUnits: null,
    retainedUnits: null,
    restockedUnits: 0,
    recordedSaleOutflow: 0,
    refundUncertain: false,
    undatedSales: false,
    replayReconciled: true,
    firstStockDay: "2026-11-01",
    minOnHand: 4,
    maxOnHand: 7,
    expiryOrHoldRisk: false,
    locationActivity: true,
    ...overrides,
  });
}

test("a quiet verified in-stock day is zero; unobserved days remain unknown", () => {
  assert.equal(day().availability, "in_stock");
  assert.equal(day().grossUnits, 0);
  assert.equal(day({ locationActivity: false }).reason, "operating_status_unknown");
  assert.equal(day({ expiryOrHoldRisk: true }).reason, "expiry_or_hold");
  assert.equal(day({ firstStockDay: "2026-12-02" }).availability, "before_first_stock");
  assert.equal(day({ replayReconciled: false }).reason, "unreconciled_inventory");
  assert.equal(day({ replayReconciled: false }).grossUnits, null);
});

test("physical stockouts and intraday depletion censor demand without removing recorded sales", () => {
  const empty = day({ minOnHand: 0, maxOnHand: 0, locationActivity: false });
  const soldOut = day({ minOnHand: 0, grossUnits: 2.75, retainedUnits: 2, recordedSaleOutflow: 2.75 });
  assert.equal(empty.availability, "stockout");
  assert.equal(empty.grossUnits, null);
  assert.equal(soldOut.availability, "partial_stockout");
  assert.equal(soldOut.grossUnits, 2.75);
});

test("gross demand, retained sales and physical restocks are distinct", () => {
  const refunded = day({ grossUnits: 4.5, retainedUnits: 0, recordedSaleOutflow: 4.5, restockedUnits: 1.5 });
  assert.equal(refunded.availability, "in_stock");
  assert.deepEqual([refunded.grossUnits, refunded.retainedUnits, refunded.restockedUnits], [4.5, 0, 1.5]);
  const uncertain = day({ grossUnits: 4.5, recordedSaleOutflow: 4.5, refundUncertain: true });
  assert.equal(uncertain.availability, "in_stock");
  assert.equal(uncertain.grossUnits, 4.5);
  assert.equal(uncertain.retainedUnits, null);
});

test("incomplete sales evidence is never used as a confirmed zero", () => {
  assert.equal(day({ recordedSaleOutflow: 2 }).reason, "incomplete_sale_evidence");
  assert.equal(day({ undatedSales: true }).grossUnits, null);
  assert.equal(day({ grossUnits: -1, recordedSaleOutflow: -1 }).availability, "unknown");
  assert.equal(day({ grossUnits: Infinity }).grossUnits, null);
  assert.equal(day({ restockedUnits: NaN }).restockedUnits, null);
});

test("baselines use eligible days only and respect window and horizon", () => {
  const sold = day({ grossUnits: 2.5, retainedUnits: 2.5, recordedSaleOutflow: 2.5 });
  const eligible = [day(), ...Array(5).fill(sold), day()];
  const trailing = [
    ...eligible,
    day({ minOnHand: 0, maxOnHand: 0 }),
    day({ minOnHand: 0, grossUnits: 3, recordedSaleOutflow: 3 }),
    day({ expiryOrHoldRisk: true }),
  ];
  const forecast = calculateBaselines(trailing, 14, 14);
  assert.equal(forecast.eligibleDays, 7);
  assert.equal(forecast.nonzeroDays, 5);
  assert.equal(forecast.stockoutDays, 2);
  assert.equal(forecast.unknownDays, 1);
  assert.deepEqual(forecast.naive, { dailyUnits: 0, horizonUnits: 0 });
  assert.deepEqual(forecast.movingAverage, { dailyUnits: 12.5 / 7, horizonUnits: 25 });
  assert.equal(calculateBaselines(trailing, 7, 7).status, "insufficient_data");
});

test("coverage gates produce null forecasts; fully observed zero demand stays zero", () => {
  const sparse = calculateBaselines([day({ grossUnits: 2, recordedSaleOutflow: 2 })], 30, 7);
  assert.equal(sparse.minimumEligibleDays, 15);
  assert.equal(sparse.status, "insufficient_data");
  assert.deepEqual(sparse.movingAverage, { dailyUnits: null, horizonUnits: null });
  const zero = calculateBaselines(Array.from({ length: 7 }, () => day()), 7, 7);
  assert.equal(zero.status, "baseline");
  assert.deepEqual(zero.movingAverage, { dailyUnits: 0, horizonUnits: 0 });
  assert.equal(dailyVelocity(2, 0), null);
  assert.equal(dailyVelocity(Infinity, 1), null);
});
