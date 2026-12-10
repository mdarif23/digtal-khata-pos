import assert from "node:assert/strict";
import { test } from "node:test";
import { projectCash, type CashForecast, type ForecastCashEvent } from "./finance.forecast.calculations.js";
import { createCashPlan } from "./finance.planning.calculations.js";

const origin = "2026-12-10";
const from = "2026-12-11";
const to = "2026-12-17";
const outgoing = "2026-12-12";
const receipt = "2026-12-14";
const afterReceipt = "2026-12-15";

function forecast(opening: string, events: [string, "in" | "out", string][] = []): CashForecast {
  const rows: ForecastCashEvent[] = events.map(([date, direction, amount], index) => ({
    id: `${index}`, category: direction === "in" ? "receivable" : "payable", date, direction, amount, confidence: "confirmed", reference: "Test", basis: "Test",
  }));
  return { modelVersion: "cash-flow-v1", cutoffAt: `${origin}T10:00:00.000Z`, origin, from, to, timezone: "Asia/Dhaka",
    currency: "BDT", horizon: "7", opening, events: rows, excluded: [], assumptions: [], ...projectCash(opening, from, to, rows),
    confidence: { level: "supported", reasons: [], historyDays: 56, activeSalesDays: 30, collections: { samples: 7, medianDays: 2 }, supplierPayments: { samples: 6, medianDays: 3 } } };
}

test("limits withdrawals and immediate purchases by the intervening low, then raises dated capacity after receipts", () => {
  const cash = createCashPlan(forecast("100.00", [[outgoing, "out", "55.00"], [receipt, "in", "100.00"]]), "100.00", 3000n, [], false);
  assert.equal(cash.immediateCapacity, "15.00");
  assert.equal(cash.baseline.closingAvailable, "145.00");
  assert.equal(cash.baseline.daily.find((row) => row.date === receipt)?.capacityFromDate, "15.00");
  assert.equal(cash.baseline.daily.find((row) => row.date === afterReceipt)?.capacityFromDate, "115.00");
  const above = cash.evaluate([{ date: origin, amount: "15.01" }]);
  assert.equal(above.firstReserveBreach, outgoing);
  assert.equal(above.fundingGap, "0.01");
  assert.equal(cash.evaluate([{ date: origin, amount: "15.00" }]).status, "within_model");
});

test("compares upfront and credit terms against obligations and reveals late installment gaps", () => {
  const base = forecast("150.00", [[outgoing, "out", "100.00"], [receipt, "in", "80.00"]]);
  const hold = { id: "PO", date: from, amount: "10.00", label: "Open order", basis: "Expected delivery" };
  const cash = createCashPlan(base, "150.00", 3000n, [hold], false);
  assert.equal(cash.immediateCapacity, "10.00");
  const upfront = cash.evaluate([{ date: origin, amount: "65.00" }]);
  assert.equal(upfront.firstShortage, outgoing);
  assert.equal(upfront.fundingGap, "55.00");
  const credit = cash.evaluate([{ date: origin, amount: "10.00" }, { date: afterReceipt, amount: "60.00" }]);
  assert.equal(credit.status, "within_model");
  assert.equal(credit.immediatePayment, "10.00");
  assert.equal(credit.futurePayment, "60.00");
  assert.equal(credit.totalPayment, "70.00");
  assert.equal(cash.evaluate([{ date: afterReceipt, amount: "95.00" }]).fundingGap, "5.00");
});

test("keeps potential recovery off the baseline and applies only dated proceeds", () => {
  const cash = createCashPlan(forecast("100.00", [[outgoing, "out", "90.00"]]), "100.00", 2000n, [], false);
  const scenario = cash.evaluate([], [{ date: receipt, amount: "60.00" }, { date: "2027-01-01", amount: "10.00" }]);
  assert.equal(scenario.firstReserveBreach, outgoing);
  assert.equal(scenario.closingAvailable, "70.00");
  assert.equal(cash.baseline.closingAvailable, "10.00");
  assert.equal(scenario.proceedsOutside, "10.00");
});

test("withholds affordability when critical coverage is missing or a payment lies beyond the horizon", () => {
  const base = forecast("50.00");
  assert.equal(createCashPlan(base, null, null, [], false).immediateCapacity, null);
  assert.equal(createCashPlan(base, "50.00", 2000n, [], true).immediateCapacity, null);
  const cash = createCashPlan(base, "35.00", 2000n, [], false);
  assert.equal(cash.immediateCapacity, "15.00");
  const outside = cash.evaluate([{ date: "2026-12-18", amount: "50.00" }]);
  assert.equal(outside.status, "outside_horizon");
  assert.equal(outside.paymentsOutside, "50.00");
});
