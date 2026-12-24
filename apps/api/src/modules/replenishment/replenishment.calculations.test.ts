import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateLeadTime } from "./leadTime.calculations.js";
import { calculateReplenishment } from "./replenishment.calculations.js";

type Options = Parameters<typeof calculateReplenishment>[0];
type Supply = Options["inbound"][number];

function purchase(overrides: Partial<Supply> = {}): Supply {
  return { kind: "purchase", sourceId: 1, lineId: 1, quantity: 30, expectedDate: "2026-12-16", confirmed: true, ...overrides };
}

function plan(overrides: Partial<Options> = {}) {
  return calculateReplenishment({
    today: "2026-12-09", horizon: 30, reviewDays: 14, dailyDemand: 10, confidence: "medium",
    eligibleDemand: Array<number>(30).fill(10), onHand: 40, onlineReserved: 0, cardReserved: 0,
    lots: [{ quantity: 40, expiryDate: null, expiryKnown: true }],
    inbound: [], leadTime: calculateLeadTime(1, 7, []),
    safetyStock: { method: "fixed", units: 20 },
    orderMultiple: 1, minimumOrderQuantity: 0, maximumOrderQuantity: null,
    ...overrides,
  });
}

test("the controlled example gives 160 units to buy and shows the earlier stockout", () => {
  const result = plan({ inbound: [purchase()] });
  assert.equal(result.coverageDays, 4);
  assert.deepEqual(result.stockout, { date: "2026-12-12", daysRemaining: 4, timing: "projected" });
  assert.equal(result.projectedInventory[4]!.unmet, 10);
  assert.equal(result.projectedInventory[7]!.received, 30);
  assert.equal(result.recommendation.reorderPoint, 90);
  assert.equal(result.recommendation.position, 70);
  assert.equal(result.recommendation.target, 230);
  assert.equal(result.recommendation.targetGap, 160);
  assert.equal(result.recommendation.quantity, 160);
  assert.equal(result.recommendation.orderBy, "2026-12-09");
  assert.equal(result.recommendation.stockoutBeforeNewReceipt, true);
});

test("overdue, undated and unconfirmed inbound remains visible without credit", () => {
  const result = plan({ inbound: [
    purchase({ expectedDate: "2026-12-08" }),
    purchase({ kind: "transfer", expectedDate: null }),
    purchase({ confirmed: false }),
    purchase({ expectedDate: "2027-02-01" }),
    purchase({ expectedDate: "2026-12-12" }),
  ] });
  assert.deepEqual(result.inbound.map(({ timing }) => timing), ["overdue", "undated", "unconfirmed", "outside_horizon", "scheduled"]);
  assert.equal(result.projectedInventory.reduce((total, day) => total + day.received, 0), 30);
  assert.equal(result.stockout?.date, "2026-12-15");
  assert.equal(result.recommendation.position, 70);
});

test("reserves once, consumes FEFO, and removes expiry once after the business-local date", () => {
  const result = plan({
    onHand: 80, onlineReserved: 12, cardReserved: 3, lots: [
      { quantity: 20, expiryDate: null, expiryKnown: true },
      { quantity: 10, expiryDate: "2026-12-08", expiryKnown: true },
      { quantity: 50, expiryDate: "2026-12-09", expiryKnown: true },
    ],
  });
  assert.deepEqual(result.availability, { onHand: 80, expired: 10, restricted: 0, reserved: 15, sellable: 70, available: 55, reconciled: true });
  assert.equal(result.projectedInventory[0]!.ending, 45);
  assert.equal(result.projectedInventory[1]!.expired, 25);
  assert.equal(result.projectedInventory[1]!.ending, 10);
  assert.equal(result.projectedInventory[2]!.expired, 0);
  assert.equal(result.recommendation.position, 30);
});

test("physical stock reconciles while quality restrictions and the sale cutoff reduce planning supply once", () => {
  const result = plan({ onlineReserved: 2, lots: [
    { quantity: 10, usable: 0, expiryDate: "2026-12-08", expiryKnown: true },
    { quantity: 30, usable: 25, expiryDate: "2026-12-13", saleUntil: "2026-12-09", expiryKnown: true },
  ] });
  assert.deepEqual(result.availability, { onHand: 40, expired: 10, restricted: 5, reserved: 2, sellable: 25, available: 23, reconciled: true });
  assert.equal(result.projectedInventory[1]!.pastCutoff, 13);
  assert.equal(result.projectedInventory[4]!.expired, 0);
  assert.equal(result.recommendation.position, 10);
});

test("rounds 50 pieces to 5 cartons and surfaces quantity limit conflicts", () => {
  const options: Partial<Options> = {
    onHand: 10, lots: [{ quantity: 10, expiryDate: null, expiryKnown: true }], reviewDays: 5,
    leadTime: calculateLeadTime(1, 1, []), safetyStock: { method: "fixed", units: 0 }, orderMultiple: 12,
  };
  const result = plan(options);
  assert.equal(result.recommendation.targetGap, 50);
  assert.equal(result.recommendation.packages, 5);
  assert.equal(result.recommendation.quantity, 60);
  assert.equal(plan({ ...options, minimumOrderQuantity: 62 }).recommendation.quantity, 72);
  const limited = plan({ ...options, maximumOrderQuantity: 59 });
  assert.equal(limited.recommendation.quantity, null);
  assert.equal(limited.recommendation.reason, "purchase_quantity_constraint");
});

test("withholds quantities for incomplete evidence and keeps the forecast horizon honest", () => {
  assert.equal(plan({ dailyDemand: null }).recommendation.reason, "insufficient_demand");
  assert.deepEqual(plan({ dailyDemand: null }).projectedInventory, []);
  assert.equal(plan({ onHand: 41 }).recommendation.reason, "unreconciled_inventory");
  assert.equal(plan({ onlineReserved: 42 }).recommendation.reason, "commitments_exceed_sellable_stock");
  assert.equal(plan({ leadTime: calculateLeadTime(null, null, []) }).recommendation.reason, "lead_time_unknown");
  const short = plan({ horizon: 14 }).recommendation;
  assert.equal(short.reason, "forecast_horizon_too_short");
  assert.equal(short.target, null);
  assert.equal(plan({ dailyDemand: 0 }).coverageDays, null);
  assert.equal(plan({ dailyDemand: 0 }).stockout, null);
  assert.equal(plan({ dailyDemand: null, onHand: 0, lots: [] }).stockout?.timing, "current");
});

test("uses the median full delivery only with sufficient supplier evidence", () => {
  const observations = [
    { firstDays: 3, fullDays: 5, late: false }, { firstDays: 4, fullDays: 7, late: true },
    { firstDays: 5, fullDays: 9, late: null }, { firstDays: 1, fullDays: null, late: null },
    { firstDays: -1, fullDays: 0, late: false },
  ];
  const historical = calculateLeadTime(1, 12, observations);
  assert.equal(historical.source, "historical");
  assert.equal(historical.days, 7);
  assert.equal(historical.first.samples, 4);
  assert.equal(historical.full.samples, 3);
  assert.equal(historical.full.standardDeviation, 2);
  assert.equal(historical.partialOrUnverifiedFullSamples, 1);
  assert.equal(historical.promisedSamples, 2);
  assert.equal(historical.lateReceipts, 1);
  assert.equal(calculateLeadTime(1, 0, observations.slice(0, 2)).days, 0);
  assert.equal(calculateLeadTime(1, null, observations.slice(0, 2)).source, "unknown");
});

test("supports fixed, buffer-day and evidence-gated statistical safety stock", () => {
  assert.equal(plan({ safetyStock: { method: "buffer_days", days: 3 } }).safetyStock.units, 30);
  const options = { safetyStock: { method: "statistical", serviceLevel: 95 } } as const;
  assert.equal(plan({ ...options, confidence: "low" }).recommendation.reason, "safety_stock_evidence_insufficient");
  assert.equal(plan({ ...options, eligibleDemand: [0, ...Array<number>(29).fill(10)] }).safetyStock.units, null);
  assert.equal(plan(options).safetyStock.units, 0);
  const leadTime = calculateLeadTime(1, null, [5, 7, 9].map((fullDays) => ({ firstDays: 2, fullDays, late: null })));
  assert.ok(Math.abs(plan({ ...options, leadTime }).safetyStock.units! - 32.89708) < 1e-7);
});
