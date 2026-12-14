import assert from "node:assert/strict";
import { test } from "node:test";
import type { DemandDay } from "./demandAnalytics.calculations.js";
import { backtestDemand, forecastHistoryDays } from "./forecasting.backtest.js";
import { calculateDemandForecast } from "./forecasting.calculations.js";
import { fitForecastModel, forecastModels } from "./forecasting.models.js";

function history(units: number[]) {
  return units.map((grossUnits, index): DemandDay => ({
    day: new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10),
    availability: "in_stock",
    reason: "reconciled_stock_and_activity",
    grossUnits,
    retainedUnits: grossUnits,
    restockedUnits: 0,
    refundUncertain: false,
  }));
}

test("weighted forecasts use calendar recency and smoothing carries its level through gaps", () => {
  const linear = forecastModels.find((model) => model.id === "weighted_linear")!;
  const quadratic = forecastModels.find((model) => model.id === "weighted_quadratic")!;
  const smoothing = forecastModels.find((model) => model.id === "smoothing_05")!;
  assert.equal(fitForecastModel(linear, [2, null, 8]), 6.5);
  assert.ok(Math.abs(fitForecastModel(quadratic, [2, null, 8])! - 7.4) < 1e-10);
  assert.equal(fitForecastModel(smoothing, [2, null, 8, 4]), 4.5);
  assert.equal(fitForecastModel(smoothing, [2, null, 0]), 1);
  assert.equal(fitForecastModel(linear, [null]), null);
  assert.equal(fitForecastModel(smoothing, [null]), null);
});

test("stable demand retains the moving average and reports horizon totals and medium confidence", () => {
  const days = history(Array<number>(49).fill(3));
  const result = calculateDemandForecast(days, 7, 7);
  assert.equal(result.selected?.model.method, "moving_average");
  assert.equal(result.selected?.horizonUnits, 21);
  assert.equal(result.weightedMovingAverage.horizonUnits, 21);
  assert.equal(result.exponentialSmoothing.horizonUnits, 21);
  assert.equal(result.observationStart, days[42]!.day);
  assert.equal(result.observationEnd, days[48]!.day);
  assert.equal(result.confidence.level, "medium");
  assert.equal(result.backtest.evidence, "reconstructed_history");
  assert.deepEqual(result.backtest.calibration.origins, [7, 14, 21].map((index) => days[index]!.day));
  assert.deepEqual(result.backtest.evaluation.origins, [28, 35, 42].map((index) => days[index]!.day));
  assert.deepEqual(result.backtest.methods[0]!.evaluation, { mae: 0, rmse: 0, wape: 0, bias: 0, meanActual: 21 });
});

test("later outcomes affect held-out accuracy without changing calibrated models or parameters", () => {
  const regular = history(Array.from({ length: 49 }, (_, index) => index + 1));
  const changed = history(regular.map((day, index) => index < 42 ? day.grossUnits! : 1_000));
  const original = backtestDemand(regular, 7, 7);
  const withSpike = backtestDemand(changed, 7, 7);
  assert.equal(original.selectedModel.method, "naive");
  assert.equal(original.selection, "rolling_calibration");
  assert.deepEqual(withSpike.selectedModel, original.selectedModel);
  assert.deepEqual(withSpike.methods.map(({ model }) => model), original.methods.map(({ model }) => model));
  assert.equal(original.methods.find(({ model }) => model.method === "exponential_smoothing")!.model.id, "smoothing_08");
  assert.deepEqual(original.methods.find(({ model }) => model.method === "naive")!.evaluation, {
    mae: 28, rmse: Math.hypot(...Array<number>(3).fill(28 / Math.sqrt(3))), wape: 28 / 273, bias: -28, meanActual: 273,
  });
  assert.ok(withSpike.methods.find(({ model }) => model.method === "naive")!.evaluation!.bias! < -28);
});

test("excludes stockout targets from scores and sparse training from rolling fits", () => {
  const days = history(Array<number>(49).fill(2));
  days[9] = { ...days[9]!, availability: "partial_stockout", reason: "physical_stock_reached_zero", grossUnits: 500 };
  days[43] = { ...days[43]!, availability: "unknown", reason: "operating_status_unknown", grossUnits: null };
  const result = backtestDemand(days, 7, 7);
  assert.equal(result.calibration.skippedTraining, 1);
  assert.equal(result.calibration.skippedActuals, 1);
  assert.equal(result.calibration.scoredFolds, 1);
  assert.equal(result.evaluation.skippedActuals, 1);
  assert.equal(result.evaluation.scoredFolds, 2);
  assert.equal(result.selection, "moving_average_default");
  assert.equal(result.methods[0]!.evaluation!.mae, 0);
});

test("bias is forecast minus actual, and poor holdout accuracy lowers confidence", () => {
  const result = calculateDemandForecast(history(Array.from({ length: 49 }, (_, i) => i < 42 ? 2 : 40)), 7, 7);
  assert.equal(result.selected?.model.method, "moving_average");
  assert.equal(result.confidence.level, "low");
  assert.ok(result.confidence.reasons.includes("high_evaluation_error"));
  assert.ok(result.confidence.reasons.includes("high_evaluation_bias"));
  assert.equal(result.backtest.methods[0]!.evaluation!.bias, -266 / 3);
});

test("zero-actual horizons have no relative error, while sparse history has no forecast", () => {
  const zero = calculateDemandForecast(history(Array<number>(49).fill(0)), 7, 7);
  assert.equal(zero.selected?.horizonUnits, 0);
  assert.equal(zero.backtest.methods[0]!.evaluation!.wape, null);
  assert.equal(zero.confidence.level, "low");
  assert.ok(zero.confidence.reasons.includes("few_nonzero_observations"));
  const sparse = calculateDemandForecast(history([2]), 7, 7);
  assert.equal(sparse.selected, null);
  assert.equal(sparse.exponentialSmoothing.horizonUnits, null);
  assert.ok(sparse.comparisonForecasts.every(({ horizonUnits }) => horizonUnits === null));
  assert.equal(sparse.confidence.level, "insufficient_data");
  assert.equal(sparse.backtest.methods[0]!.evaluation, null);
});

test("longer horizons use aligned calendar blocks and keep bounded history", () => {
  const daysNeeded = forecastHistoryDays(90, 90);
  assert.equal(daysNeeded, 630);
  const days = history(Array<number>(daysNeeded).fill(2.5));
  const result = calculateDemandForecast(days, 90, 90);
  assert.equal(result.selected?.horizonUnits, 225);
  assert.deepEqual(result.backtest.evaluation.origins, [360, 450, 540].map((index) => days[index]!.day));
  assert.equal(result.confidence.evidence.evaluationFolds, 3);
});
