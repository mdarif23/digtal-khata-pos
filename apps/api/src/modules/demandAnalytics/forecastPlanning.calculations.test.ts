import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareDemandDay } from "./demandAnalytics.calculations.js";
import { applyForecastPlanning, appliesOn, calendarDay, type Adjustment } from "./forecastPlanning.calculations.js";
import { adjustmentSchema } from "./forecastPlanning.schema.js";
import { calculateDemandForecast } from "./forecasting.calculations.js";
import { fitForecastProfile, forecastModels } from "./forecasting.models.js";
import { planStockBalance, transferNeed, transferableSurplus } from "../replenishment/stockBalancing.calculations.js";

test("uses the 30-day average for planning when weekly seasonality wins the comparison", () => {
  const week = [2, 5, 9, 1, 20, 7, 4];
  const history = Array.from({ length: 140 }, (_, index) => prepareDemandDay({
    day: calendarDay("2026-01-01", index), grossUnits: week[index % 7]!, retainedUnits: null, restockedUnits: 0,
    recordedSaleOutflow: week[index % 7]!, refundUncertain: false, undatedSales: false, replayReconciled: true,
    firstStockDay: "2026-01-01", minOnHand: 5, maxOnHand: 30, expiryOrHoldRisk: false, locationActivity: true,
  }));
  const forecast = calculateDemandForecast(history, 30, 14);
  assert.equal(forecast.selected?.model.method, "moving_average");
  assert.equal(forecast.selected?.horizonUnits, forecast.movingAverage.horizonUnits);
  assert.equal(forecast.backtest.selectedModel.method, "seasonal_weekly");
  const weekly = forecast.comparisonForecasts.find(({ model }) => model.method === "seasonal_weekly");
  assert.deepEqual(weekly?.dailyProfile?.slice(0, 7).map(Math.round), week);
  assert.ok(forecast.backtest.methods.find(({ model }) => model.method === "seasonal_weekly")!.evaluation!.mae! < 1e-8);
  const averageScore = forecast.backtest.methods.find(({ model }) => model.method === "moving_average")!.evaluation;
  assert.ok(averageScore?.wape && averageScore.wape > 0);
  assert.equal(forecast.confidence.evidence.wape, averageScore.wape);
  const shorter = calculateDemandForecast(history.slice(-40), 30, 14);
  assert.equal(shorter.comparisonForecasts.find(({ model }) => model.method === "seasonal_weekly")?.horizonUnits, null);
});

test("intermittent forecasting uses the SBA correction and rejects censored days or too few sale days", () => {
  const model = forecastModels.find(({ id }) => id === "sba_01")!;
  const sparse = Array.from({ length: 30 }, (_, day) => day % 5 === 0 ? 10 : 0);
  assert.deepEqual(fitForecastProfile(model, sparse, 30, 3), [1.9, 1.9, 1.9]);
  const uncertain: (number | null)[] = [...sparse];
  uncertain[1] = null;
  assert.equal(fitForecastProfile(model, uncertain, 30, 3), null);
  assert.equal(fitForecastProfile(model, Array(30).fill(0), 30, 3), null);
});

test("applies specific events before explicit overrides, without changing the statistical forecast", () => {
  const base = [10, 20, 10];
  const scope = { variantId: null, categoryId: null, start: "2026-12-30", end: "2027-01-03" };
  const town: Adjustment = { ...scope, id: 3, kind: "event", annual: true, value: 50 };
  const variant: Adjustment = { ...town, id: 2, variantId: 11, value: 100 };
  const override: Adjustment = { ...scope, id: 5, variantId: 11, kind: "override", mode: "manual",
    start: "2027-01-01", end: "2027-01-01", value: 3 };
  assert.equal(appliesOn(town, "2028-01-03"), true);
  assert.equal(appliesOn(town, "2026-01-02"), false);
  assert.equal(appliesOn(town, "2028-01-04"), false);
  const result = applyForecastPlanning(base, "2026-12-31", 3, [town, variant, override]);
  assert.deepEqual(result.days, [20, 3, 20]);
  assert.deepEqual(base, [10, 20, 10]);
  assert.deepEqual(result.applied, [{ id: 2, coveredDays: 3, changedDays: 3 }, { id: 5, coveredDays: 1, changedDays: 1 }]);
});

test("launch assumptions retire when history becomes sufficient and incomplete manual ranges stay unknown", () => {
  const launch: Adjustment = { kind: "launch", id: 1, variantId: 11, categoryId: null,
    start: "2026-12-01", end: "2026-12-05", value: 5, safetyUnits: 2, minimumUnits: 3, initialPurchase: 4, reviewDays: 5 };
  assert.equal(applyForecastPlanning(null, "2026-12-01", 5, [launch]).total, 25);
  assert.equal(applyForecastPlanning(null, "2026-12-01", 6, [launch]).total, null);
  assert.equal(applyForecastPlanning([1, 2, 3, 4, 5], "2026-12-01", 5, [launch]).total, 15);
  assert.equal(adjustmentSchema.safeParse({ kind: "override", mode: "percent", value: -120,
    start: "2026-12-01", end: "2026-12-05", reason: "Closure" }).success, false);
});

test("transfer surplus protects demand, holds, draft quantities, serials and the existing FEFO shipment order", () => {
  const stock = { available: 30, draftUnits: 3, sourceDemand: [2, 2, 3], safetyUnits: 4, today: "2026-12-09",
    arrival: "2026-12-10", protectionEnd: "2026-12-12", serialReconciled: true };
  const sound = { quantity: 30, expiryDate: null, expiryKnown: true };
  assert.equal(transferableSurplus({ ...stock, lots: [sound] }), 16);
  assert.equal(transferableSurplus({ ...stock, lots: [{ ...sound, usable: 4 }] }), 4);
  assert.equal(transferableSurplus({ ...stock, lots: [{ ...sound, usable: 0, unrestricted: 0 }, sound] }), 16);
  assert.equal(transferableSurplus({ ...stock, lots: [{ ...sound, expiryDate: "2026-12-20", saleUntil: "2026-12-11" }, sound] }), 0);
  assert.equal(transferableSurplus({ ...stock, lots: [{ ...sound, expiryDate: "2026-12-09" }, sound] }), 0);
  assert.equal(transferableSurplus({ ...stock, lots: [sound], serialReconciled: false }), 0);
  assert.equal(transferableSurplus({ ...stock, lots: [{ ...sound, quantity: 1, expiryDate: "2026-12-11" }, sound] }), 0);
  const days = [{ unmet: 3, ending: 0 }, { unmet: 2, ending: 0 }, { unmet: 0, ending: 1 }];
  assert.equal(transferNeed(days, 1, 4, 2), 3);
});

test("allocates earlier shortages first and shares limited stock among equally urgent branches", () => {
  const moves = planStockBalance([
    { id: 1, excess: 10, shortage: 0 },
    { id: 2, excess: 0, shortage: 2, urgency: 0 },
    { id: 3, excess: 0, shortage: 6, urgency: 1 },
    { id: 4, excess: 0, shortage: 6, urgency: 1 },
    { id: 5, excess: 100, shortage: 2, urgency: 2 },
  ]);
  assert.deepEqual(moves, [
    { fromId: 1, toId: 2, quantity: 2 },
    { fromId: 1, toId: 3, quantity: 4 },
    { fromId: 1, toId: 4, quantity: 4 },
  ]);
});
