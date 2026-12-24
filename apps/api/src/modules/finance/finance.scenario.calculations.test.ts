import assert from "node:assert/strict";
import { test } from "node:test";
import type { CashRiskPolicy } from "./finance.cashRisk.calculations.js";
import { projectCash, type CashForecast, type ForecastCashEvent } from "./finance.forecast.calculations.js";
import { baselineAssumptions, evaluateScenario, scenarioPresets } from "./finance.scenario.calculations.js";

const origin = "2026-12-26";
const from = "2026-12-27";
const to = "2027-01-02";
const policy: CashRiskPolicy = { currency: "BDT", reserveMethod: "fixed", reserveAmount: "50000.00", reserveDays: null,
  horizon: "7", alertsEnabled: false, cooldownHours: 24 };

function event(id: string, date: string, category: string, direction: "in" | "out", amount: string, confidence: ForecastCashEvent["confidence"] = "confirmed"): ForecastCashEvent {
  return { id, date, category, direction, amount, confidence, reference: id, basis: "Forecast" };
}

function forecast(opening: string | null, events: ForecastCashEvent[]): CashForecast {
  return { modelVersion: "cash-flow-v1", cutoffAt: `${origin}T10:00:00.000Z`, origin, from, to, timezone: "Asia/Dhaka",
    currency: "BDT", horizon: "7", opening, events, excluded: [], assumptions: [],
    ...(opening === null ? { daily: [], monthly: [] } : projectCash(opening, from, to, events)),
    confidence: { level: opening === null ? "unavailable" : "supported", reasons: [], historyDays: 56, activeSalesDays: 30,
      collections: { samples: 6, medianDays: 2 }, supplierPayments: { samples: 8, medianDays: 3 } },
  };
}

test("baseline agrees with the forecast and equipment changes both daily and monthly paths", () => {
  const base = forecast("200000.00", [event("receipt", from, "receivable", "in", "180000.00"), event("supplier", "2027-01-01", "payable", "out", "150000.00")]);
  const baseline = evaluateScenario(base, "200000.00", policy, baselineAssumptions);
  const comparison = evaluateScenario(base, "200000.00", policy, { ...baselineAssumptions,
    movements: [{ kind: "equipment", date: "2026-12-30", amount: "100000.00", note: "Replacement" }] });
  assert.equal(baseline.closingCash, "230000.00");
  assert.equal(comparison.closingCash, "130000.00");
  assert.equal(comparison.additionalCommitments, "100000.00");
  assert.deepEqual(comparison.daily.map((day) => day.cashClosing), ["380000.00", "380000.00", "380000.00", "280000.00", "280000.00", "130000.00", "130000.00"]);
  assert.deepEqual(comparison.monthly.map((month) => month.cashClosing), ["280000.00", "130000.00"]);
  assert.equal(base.daily.at(-1)?.closing, "230000.00");
});

test("presets change only eligible receipts and show amounts shifted outside the window", () => {
  const base = forecast("100.00", [event("sales", from, "cash_sales", "in", "20.05", "estimated"),
    event("committed", from, "payable", "out", "100.00"), event("posted", from, "cash_sales", "in", "50.00", "recorded"),
    event("customer", "2026-12-29", "receivable", "in", "10.00"), event("settlement", "2027-01-02", "settlement", "in", "5.00")]);
  const optimistic = evaluateScenario(base, "100.00", policy, scenarioPresets[1]!.assumptions);
  const pessimistic = evaluateScenario(base, "100.00", policy, scenarioPresets[2]!.assumptions);
  assert.equal(optimistic.daily[0]?.inflow, "82.06");
  assert.equal(optimistic.outflow, "100.00");
  assert.equal(pessimistic.daily[0]?.inflow, "68.05");
  assert.equal(pessimistic.outflow, "100.00");
  assert.deepEqual(pessimistic.outside, { count: 2, inflow: "15.00", outflow: "0.00" });
});

test("uses agreed supplier dates without shifting booked or rescheduled payments", () => {
  const base = forecast("30.00", [event("supplier", from, "payable", "out", "60.00"),
    event("stale", "2026-12-29", "payable", "out", "10.00"), event("booked", from, "payable", "out", "10.00", "recorded")]);
  const changed = evaluateScenario(base, "30.00", policy, { ...baselineAssumptions,
    supplierReschedules: [
      { id: "supplier", originalDate: from, agreedDate: "2027-01-02" },
      { id: "stale", originalDate: from, agreedDate: "2027-01-02" },
      { id: "booked", originalDate: from, agreedDate: "2027-01-02" },
    ] });
  assert.deepEqual(changed.daily.filter((day) => day.outflow !== "0.00").map((day) => [day.date, day.outflow]),
    [[from, "10.00"], ["2026-12-29", "10.00"], ["2027-01-02", "60.00"]]);
  assert.equal(changed.shortage.firstDate, "2027-01-02");
  assert.equal(changed.ignored.length, 2);
});

test("distinguishes recorded and available reserve balances and preserves unavailable estimates", () => {
  const smallerReserve = { ...policy, reserveAmount: "20.00" };
  const changes = { ...baselineAssumptions, movements: [
    { kind: "withdrawal" as const, date: from, amount: "70.00", note: "" },
    { kind: "capital" as const, date: "2027-01-01", amount: "80.00", note: "" },
  ] };
  const known = evaluateScenario(forecast("100.00", []), "50.00", smallerReserve, changes);
  assert.equal(known.daily[0]?.closing, "30.00");
  assert.equal(known.daily[0]?.availableClosing, "-20.00");
  assert.equal(known.shortage.maxFundingGap, "20.00");
  assert.equal(known.shortage.firstRecoveryDate, "2027-01-01");
  assert.equal(known.reserve.maxFundingGap, "40.00");
  assert.equal(evaluateScenario(forecast("100.00", []), null, smallerReserve, changes).reserve.daysBelowReserve, null);
  const empty = evaluateScenario(forecast(null, []), null, smallerReserve, changes);
  assert.equal(empty.closingCash, null);
  assert.equal(empty.outflow, null);
  assert.equal(empty.daily.length, 0);
});
