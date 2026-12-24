import assert from "node:assert/strict";
import { test } from "node:test";
import { assessCashRisk, type CashRiskPolicy } from "./finance.cashRisk.calculations.js";
import { projectCash, type CashForecast, type ForecastCashEvent } from "./finance.forecast.calculations.js";

const origin = "2026-12-10";
const from = "2026-12-11";
const to = "2026-12-17";
const noReserve: CashRiskPolicy = { currency: "BDT", reserveMethod: "none", reserveAmount: null, reserveDays: null,
  horizon: "7", alertsEnabled: false, cooldownHours: 24 };
const fixed = (amount: string): CashRiskPolicy => ({ ...noReserve, reserveMethod: "fixed", reserveAmount: amount });
const event = (date: string, category: string, direction: "in" | "out", amount: string): ForecastCashEvent => ({
  id: `${category}:${date}`, date, category, direction, amount, confidence: "confirmed", reference: category, basis: "Calendar reconciliation",
});

function forecast(opening: string | null, events: ForecastCashEvent[] = []): CashForecast {
  return {
    modelVersion: "cash-flow-v1", cutoffAt: `${origin}T10:00:00.000Z`, origin, from, to, timezone: "Asia/Dhaka",
    currency: "BDT", horizon: "7", opening, events, excluded: [], assumptions: [],
    ...(opening === null ? { daily: [], monthly: [] } : projectCash(opening, from, to, events)),
    confidence: { level: opening === null ? "unavailable" : "supported", reasons: [], historyDays: 56, activeSalesDays: 30,
      collections: { samples: 0, medianDays: null }, supplierPayments: { samples: 0, medianDays: null } },
  };
}

test("detects a temporary shortage and gives the exact gap, receipts and obligations", () => {
  const rows = [event(from, "receivable", "in", "20000.00"), event("2026-12-12", "payable", "out", "120000.01"),
    event("2026-12-14", "receivable", "in", "100000.00")];
  const risk = assessCashRisk(forecast("80000.00", rows), "80000.00", noReserve);
  assert.deepEqual(risk.shortage, { firstDate: "2026-12-12", firstRecoveryDate: "2026-12-14", minimumBalance: "-20000.01",
    minimumDate: "2026-12-12", maxFundingGap: "20000.01" });
  assert.deepEqual(risk.expectedReceipts, [rows[0]]);
  assert.deepEqual(risk.obligations, [rows[1]]);
  assert.deepEqual(risk.recommendations.map((entry) => entry.code), ["fund_shortfall", "confirm_receipts", "review_payables"]);
});

test("uses verified available cash and counts only days strictly below the target", () => {
  const rows = [event(from, "payroll", "out", "10.00"), event("2026-12-12", "expense", "out", "5.50"),
    event("2026-12-14", "receivable", "in", "5.50")];
  const risk = assessCashRisk(forecast("100.00", rows), "50.00", fixed("40.00"));
  assert.equal(risk.shortage.maxFundingGap, "0.00");
  assert.equal(risk.reserve.firstBreachDate, "2026-12-12");
  assert.equal(risk.reserve.daysBelowReserve, 2);
  assert.equal(risk.reserve.currentCoveragePercent, "125.00");
  assert.equal(risk.reserve.minimumCoveragePercent, "86.25");
  assert.equal(risk.reserve.maxFundingGap, "5.50");
  assert.equal(risk.reserve.cashAboveReserve, "10.00");
  assert.deepEqual(risk.obligations, [rows[1]]);
});

test("rounds expense-day targets up, flags a current breach, and suspends mismatched currency policies", () => {
  const policy: CashRiskPolicy = { ...noReserve, reserveMethod: "expense_days", reserveAmount: "100.01", reserveDays: 4 };
  const known = forecast("5.00");
  const risk = assessCashRisk(known, "5.00", policy);
  assert.equal(risk.reserve.target, "13.34");
  assert.equal(risk.reserve.currentShortfall, "8.34");
  assert.equal(risk.reserve.firstBreachDate, origin);
  assert.equal(risk.reserve.daysBelowReserve, 7);
  const foreign = assessCashRisk(known, "5.00", { ...policy, currency: "USD" });
  assert.equal(foreign.reserve.target, null);
  assert.equal(foreign.confidence.level, "limited");
});

test("preserves a recorded overdraft, and distinguishes unknown availability from a zero gap", () => {
  const overdrawn = assessCashRisk(forecast("-0.01"), "0.00", noReserve);
  assert.equal(overdrawn.shortage.firstDate, origin);
  assert.equal(overdrawn.shortage.maxFundingGap, "0.01");
  const unknown = assessCashRisk(forecast("5.00"), null, fixed("20.00"));
  assert.equal(unknown.basis, "recorded_cash");
  assert.equal(unknown.reserve.daysBelowReserve, null);
  assert.equal(unknown.reserve.currentShortfall, null);
  const unavailable = assessCashRisk(forecast(null), null, fixed("20.00"));
  assert.equal(unavailable.shortage.maxFundingGap, null);
  assert.equal(unavailable.confidence.level, "unavailable");
});
