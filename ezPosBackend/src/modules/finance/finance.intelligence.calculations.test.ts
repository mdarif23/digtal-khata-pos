import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileFinancing } from "./finance.financing.calculations.js";
import { analyzeCashCycle, currentLiquidity, operatingRunway, type CapitalEvidence } from "./finance.intelligence.calculations.js";

const defaults: CapitalEvidence = { date: null, inventory: "0.00", receivables: "0.00", tradePayables: "0.00",
  cogs: "0.00", creditSales: "0.00", tradePurchases: "0.00", ambiguousAR: 0, ambiguousAP: 0 };

test("cash conversion uses daily balances against matching turnover and leaves incomplete dimensions unavailable", () => {
  const evidence = [{ ...defaults, inventory: "100.00", receivables: "40.00", tradePayables: "35.00" },
    { ...defaults, date: "2026-01-01", inventory: "-20.00", cogs: "20.00", receivables: "10.00", creditSales: "10.00", tradePayables: "5.00", tradePurchases: "5.00" }];
  const measured = analyzeCashCycle(evidence, "2026-01-01", "2026-01-02", "2025-12-31", true);
  assert.deepEqual(measured.dimensions.map((row) => row.days), [8, 10, 16]);
  assert.equal(measured.cycleDays, 2);
  const missing = analyzeCashCycle([...evidence, { ...defaults, date: "2026-01-02", ambiguousAR: 1 }], "2026-01-01", "2026-01-02", "2025-12-31", true);
  assert.deepEqual(missing.dimensions.map((row) => row.days), [8, null, 16]);
  assert.equal(missing.cycleDays, null);
  assert.equal(analyzeCashCycle(evidence, "2026-01-01", "2026-01-02", "2026-01-02", true).dimensions[0]?.days, null);
});

test("current ratios respect classification gaps and zero denominators", () => {
  const complete = currentLiquidity(40_000n, 4_000n, "90.00", 20_000n, []);
  assert.equal(complete.workingCapital, "200.00");
  assert.equal(complete.currentRatio, 2);
  assert.equal(complete.quickRatio, 0.65);
  assert.equal(complete.cashRatio, 0.45);
  assert.equal(currentLiquidity(40_000n, 4_000n, "90.00", 0n, []).currentRatio, null);
  assert.equal(currentLiquidity(40_000n, 4_000n, "90.00", 20_000n, ["Undated loan"]).workingCapital, null);
});

test("burn-based runway requires three representative complete months", () => {
  const months = ["2026-01", "2026-02", "2026-03"].map((month) => ({ month, inflow: "70000.00", outflow: "100000.00", complete: true }));
  const result = operatingRunway(months, "150000.00");
  assert.equal(result.averageMonthlyBurn, "30000.00");
  assert.equal(result.runwayMonths, 5);
  assert.equal(operatingRunway(months.map((row) => ({ ...row, inflow: "120000.00" })), "150000.00").runwayMonths, null);
  assert.equal(operatingRunway(months.slice(1), "150000.00").averageMonthlyBurn, null);
  assert.equal(operatingRunway([months[0]!, months[1]!, { ...months[2]!, outflow: "71000.00" }], "150000.00").runwayMonths, null);
});

test("posted principal and interest are allocated separately across contractual installments", () => {
  const rows = reconcileFinancing([
    { date: "2026-01-10", principal: "100.00", interest: "5.00" }, { date: "2026-02-10", principal: "100.00", interest: "5.00" },
  ], "120.00", "2.00", "2026-01-20");
  assert.deepEqual(rows.map(({ principalDue, interestDue, remaining, status }) => ({ principalDue, interestDue, remaining, status })), [
    { principalDue: "0.00", interestDue: "3.00", remaining: "3.00", status: "overdue" },
    { principalDue: "80.00", interestDue: "5.00", remaining: "85.00", status: "partial" },
  ]);
});
