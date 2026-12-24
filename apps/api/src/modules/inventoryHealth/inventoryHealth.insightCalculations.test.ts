import assert from "node:assert/strict";
import { test } from "node:test";
import { ageBucket, efficiencyRatios, expiryForecast, overstock, rankAbc, scoreHealth, sellThrough } from "./inventoryHealth.insightCalculations.js";

test("uses inclusive aging bucket boundaries and an unknown bucket", () => {
  for (const [days, bucket] of [[0, "0–30"], [30, "0–30"], [31, "31–60"], [90, "61–90"], [365, "181–365"], [366, "366+"], [null, "Unknown"]] as const) {
    assert.equal(ageBucket(days), bucket);
  }
});

test("overstock separates present and incoming quantities and leaves zero demand unestimated", () => {
  assert.deepEqual(overstock(60, 12, 1, 30), { target: 30, excess: 30, projectedExcess: 42 });
  assert.equal(overstock(60, 12, 0, 30), null);
  assert.equal(overstock(60, 12, null, 30), null);
});

test("expiry uses one FEFO forecast with reservations and excludes expired stock", () => {
  const lots = [
    { id: 3, quantity: 10, expiryDate: "2026-12-13" },
    { id: 2, quantity: 6, expiryDate: "2026-12-11" },
    { id: 1, quantity: 4, expiryDate: "2026-12-08" },
  ];
  assert.deepEqual(expiryForecast(lots, "2026-12-09", 2, 2).map(({ id, unsold }) => [id, unsold]), [[1, null], [2, 0], [3, 6]]);
  assert.equal(expiryForecast(lots, "2026-12-09", 2, null)[1]?.unsold, null);
});

test("expiry skips restricted units, applies sale buffers and shares demand and reservations", () => {
  const layers = [
    { id: 1, quantity: 100, expiryDate: "2026-12-10", recalled: true },
    { id: 2, quantity: 100, expiryDate: "2026-12-11", minimumDays: 3 },
    { id: 3, quantity: 12.5, expiryDate: "2026-12-14", minimumDays: 3, quarantined: 2 },
    { id: 4, quantity: 15, expiryDate: "2026-12-14", minimumDays: 3 },
  ];
  const result = expiryForecast(layers, "2026-12-09", 2.5, 5);
  assert.deepEqual(result.map((r) => [r.free, r.expected, r.unsold, r.blocked]), [
    [0, null, null, "Recalled"], [0, null, null, "Past sale cutoff"],
    [8, 8, 0, null], [15, 2, 13, null],
  ]);
  assert.equal(result[3]?.requiredDaily, 11.5);
  assert.equal(expiryForecast(layers, "2026-12-09", 26, 5)[3]?.unsold, null);
});

test("measured zero demand differs from missing history, including the final sale day", () => {
  const lots = [{ id: 1, quantity: 5, expiryDate: "2026-12-09" }];
  assert.equal(expiryForecast(lots, "2026-12-09", 0, null)[0]?.riskScore, null);
  const last = expiryForecast(lots, "2026-12-09", 0, 0)[0]!;
  assert.equal(last.riskScore, 100);
  assert.equal(last.requiredDaily, null);
  assert.equal(last.blocked, null);
  assert.equal(last.unsold, 5);
});

test("ABC uses positive value, preserves ties and distinguishes zero from missing", () => {
  const result = rankAbc([
    { id: 1, contribution: 75n }, { id: 3, contribution: 10n }, { id: 2, contribution: 10n },
    { id: 4, contribution: 5n }, { id: 5, contribution: 0n }, { id: 6, contribution: -10n }, { id: 7, contribution: null },
  ], 80, 95);
  assert.equal(result.total, 100n);
  assert.deepEqual(result.rows.map((row) => [row.id, row.abc, row.cumulative]),
    [[1, "A", 75], [2, "A", 85], [3, "A", 95], [4, "C", 100], [5, "Unranked", null], [6, "Unranked", null], [7, "Unavailable", null]]);
});

test("score discloses measured weight and suppresses low coverage", () => {
  const factor = (score: number | null) => ({ score, evidence: "", action: "" });
  const scores = {
    deadStock: factor(70), slowStock: factor(80), overstock: factor(100), expiry: factor(0),
    availability: factor(100), turnover: factor(null),
  };
  assert.equal(scoreHealth(scores).score, 69);
  assert.equal(scoreHealth(scores).measuredWeight, 90);
  assert.equal(scoreHealth({ ...scores, deadStock: factor(null) }).score, null);
});

test("efficiency uses average inventory and preserves unavailable ratios", () => {
  assert.deepEqual(efficiencyRatios(2000, 1000, 750, 300, 30), { average: 1500, turnover: 0.5, dio: 60, gmroi: 0.2 });
  assert.equal(efficiencyRatios(2000, 1000, 0, 0, 30)?.dio, null);
  assert.equal(efficiencyRatios(0, 0, 750, 300, 30), null);
  assert.equal(sellThrough(40, 80, 20), 40);
  assert.equal(sellThrough(110, 80, 20), null);
});
