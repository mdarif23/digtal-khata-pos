import { calculateBaselines, eligibleDemand } from "./demandAnalytics.calculations.js";
import type { DemandDay, DemandWindow, ForecastHorizon } from "./demandAnalytics.calculations.js";
import { fitForecastProfile, forecastMethods, forecastModels, forecastTrainingLength } from "./forecasting.models.js";
import type { ForecastModel } from "./forecasting.models.js";

const foldsPerStage = 3;
const minimumTuningFolds = 2;
const modelErrorTolerance = 0.05;

export function forecastHistoryDays(window: DemandWindow, horizon: ForecastHorizon) {
  return forecastTrainingLength(window) + 2 * foldsPerStage * horizon;
}

interface Fold {
  origin: string;
  actual: number;
  predictions: Map<ForecastModel["id"], number>;
}

interface Stage {
  folds: Fold[];
  skippedTraining: number;
  skippedActuals: number;
}

function finite(value: number) {
  return Number.isFinite(value) ? value : null;
}

function evaluate(folds: Fold[], model: ForecastModel) {
  if (!folds.length || folds.some((fold) => !fold.predictions.has(model.id))) return null;
  const errors = folds.map((fold) => fold.predictions.get(model.id)! - fold.actual);
  const count = errors.length;
  const mae = errors.reduce((total, error) => total + Math.abs(error) / count, 0);
  const meanActual = folds.reduce((total, fold) => total + fold.actual / count, 0);
  return {
    mae: finite(mae),
    rmse: finite(Math.hypot(...errors.map((error) => error / Math.sqrt(count)))),
    wape: meanActual > 0 ? finite(mae / meanActual) : null,
    bias: finite(errors.reduce((total, error) => total + error / count, 0)),
    meanActual: finite(meanActual),
  };
}

function scoreStage(days: readonly DemandDay[], window: DemandWindow, horizon: ForecastHorizon, blocks: number[]) {
  const stage: Stage = { folds: [], skippedTraining: 0, skippedActuals: 0 };
  for (const block of blocks) {
    const origin = days.length - block * horizon;
    if (origin < window) {
      stage.skippedTraining++;
      continue;
    }
    const training = days.slice(origin - window, origin);
    if (calculateBaselines(training, window, horizon).status === "insufficient_data") {
      stage.skippedTraining++;
      continue;
    }
    const target = days.slice(origin, origin + horizon);
    const observations = target.map(eligibleDemand);
    // Score complete calendar horizons so every model faces the same actuals.
    if (observations.some((units) => units === null)) {
      stage.skippedActuals++;
      continue;
    }
    const actual = observations.reduce<number>((total, units) => total + (units ?? 0), 0);
    const train = days.slice(Math.max(0, origin - forecastTrainingLength(window)), origin).map(eligibleDemand);
    const predictions = new Map<ForecastModel["id"], number>();
    for (const model of forecastModels) {
      const profile = fitForecastProfile(model, train, window, horizon);
      const total = profile?.reduce((sum, units) => sum + units, 0);
      if (total !== undefined && Number.isFinite(total)) predictions.set(model.id, total);
    }
    if (!Number.isFinite(actual)) {
      stage.skippedActuals++;
      continue;
    }
    stage.folds.push({ origin: target[0]!.day, actual, predictions });
  }
  return stage;
}

function stageSummary(stage: Stage) {
  return {
    scoredFolds: stage.folds.length,
    skippedTraining: stage.skippedTraining,
    skippedActuals: stage.skippedActuals,
    origins: stage.folds.map((fold) => fold.origin),
  };
}

function chooseModel(candidates: ForecastModel[], folds: Fold[]) {
  if (folds.length < minimumTuningFolds) return candidates[0]!;
  return candidates.map((model) => ({ model, metrics: evaluate(folds, model) }))
    .sort((a, b) => (a.metrics?.mae ?? Infinity) - (b.metrics?.mae ?? Infinity) ||
      Math.abs(a.metrics?.bias ?? Infinity) - Math.abs(b.metrics?.bias ?? Infinity))[0]!.model;
}

export function backtestDemand(days: readonly DemandDay[], window: DemandWindow, horizon: ForecastHorizon) {
  const olderBlocks = Array.from({ length: foldsPerStage }, (_, i) => 2 * foldsPerStage - i);
  const newerBlocks = Array.from({ length: foldsPerStage }, (_, i) => foldsPerStage - i);
  const calibration = scoreStage(days, window, horizon, olderBlocks);
  const canTune = calibration.folds.length >= minimumTuningFolds;
  const methods = forecastMethods.map((method) => {
    const model = chooseModel(forecastModels.filter((candidate) => candidate.method === method), calibration.folds);
    return { model, calibration: evaluate(calibration.folds, model) };
  });
  const bestError = Math.min(...methods.map(({ calibration: score }) => score?.mae ?? Infinity));
  const selection = canTune && Number.isFinite(bestError)
    ? methods.find(({ calibration: score }) => score?.mae != null && score.mae <= bestError * (1 + modelErrorTolerance))
    : undefined;
  const selectedModel = selection?.model ?? forecastModels[0];
  // Freeze the model and parameters before inspecting the later evaluation folds.
  const evaluation = scoreStage(days, window, horizon, newerBlocks);

  return {
    // The winner is retained for comparison with the operational default.
    selectedModel,
    selection: selection ? "rolling_calibration" as const : "moving_average_default" as const,
    evidence: "reconstructed_history" as const,
    horizon,
    calibration: stageSummary(calibration),
    evaluation: stageSummary(evaluation),
    methods: methods.map(({ model, calibration: score }) => ({
      model,
      calibration: score,
      evaluation: evaluate(evaluation.folds, model),
    })),
  };
}
