import { calculateBaselines, eligibleDemand } from "./demandAnalytics.calculations.js";
import type { DemandDay, DemandWindow, ForecastHorizon } from "./demandAnalytics.calculations.js";
import { backtestDemand } from "./forecasting.backtest.js";
import { fitForecastProfile, forecastTrainingLength } from "./forecasting.models.js";

type Baselines = ReturnType<typeof calculateBaselines>;
type Backtest = ReturnType<typeof backtestDemand>;

const confidencePolicy = {
  minimumEligibleShare: 0.8,
  minimumNonzeroDays: 3,
  minimumRecentEligibleDays: 4,
  minimumEvaluationFolds: 2,
  maximumVariation: 1,
  maximumWape: 0.35,
  maximumRelativeBias: 0.2,
} as const;

function assessConfidence(dailyDemand: (number | null)[], baseline: Baselines, backtest: Backtest, selectedModelId?: string) {
  const observed = dailyDemand.filter((units) => units !== null);
  const eligibleShare = observed.length / baseline.window;
  const mean = baseline.movingAverage.dailyUnits;
  const relativeVariation = mean !== null && mean > 0
    ? Math.hypot(...observed.map((units) => (units / mean - 1) / Math.sqrt(observed.length)))
    : null;
  const score = backtest.methods.find(({ model }) => model.id === selectedModelId)?.evaluation;
  const relativeBias = score?.bias != null && score.meanActual != null && score.meanActual > 0
    ? Math.abs(score.bias) / score.meanActual
    : null;
  const evidence = {
    eligibleShare,
    nonzeroDays: baseline.nonzeroDays,
    relativeVariation: Number.isFinite(relativeVariation) ? relativeVariation : null,
    evaluationFolds: backtest.evaluation.scoredFolds,
    wape: score?.wape ?? null,
    relativeBias: Number.isFinite(relativeBias) ? relativeBias : null,
  };
  if (baseline.status === "insufficient_data") {
    return { level: "insufficient_data" as const, reasons: ["insufficient_eligible_days"], evidence, policy: confidencePolicy };
  }

  const reasons: string[] = [];
  if (eligibleShare < confidencePolicy.minimumEligibleShare) reasons.push("incomplete_observation_window");
  if (baseline.nonzeroDays < confidencePolicy.minimumNonzeroDays) reasons.push("few_nonzero_observations");
  if (dailyDemand.slice(-7).filter((units) => units !== null).length < confidencePolicy.minimumRecentEligibleDays) {
    reasons.push("limited_recent_observations");
  }
  if (relativeVariation !== null && relativeVariation > confidencePolicy.maximumVariation) {
    reasons.push("high_demand_variability");
  }
  if (evidence.evaluationFolds < confidencePolicy.minimumEvaluationFolds) reasons.push("limited_rolling_evaluation");
  if (evidence.wape === null) reasons.push("relative_error_unavailable");
  else if (evidence.wape > confidencePolicy.maximumWape) reasons.push("high_evaluation_error");
  if (relativeBias !== null && relativeBias > confidencePolicy.maximumRelativeBias) reasons.push("high_evaluation_bias");
  const level = reasons.length ? "low" as const : "medium" as const;
  // The underlying observed-day history is reconstructed from the current database.
  reasons.push("historical_data_reconstructed");
  return { level, reasons, evidence, policy: confidencePolicy };
}

export function calculateDemandForecast(days: readonly DemandDay[], window: DemandWindow, horizon: ForecastHorizon) {
  const training = days.slice(-window);
  const baseline = calculateBaselines(training, window, horizon);
  const dailyDemand = training.map(eligibleDemand);
  const backtest = backtestDemand(days, window, horizon);
  const modelHistory = days.slice(-forecastTrainingLength(window)).map(eligibleDemand);
  const comparisonForecasts = backtest.methods.map(({ model }) => {
    if (model.method === "moving_average") {
      const { dailyUnits, horizonUnits } = baseline.movingAverage;
      return { model, dailyUnits, horizonUnits,
        dailyProfile: dailyUnits === null ? null : Array<number>(horizon).fill(dailyUnits) };
    }
    const profile = baseline.status === "baseline" ? fitForecastProfile(model, modelHistory, window, horizon) : null;
    const horizonUnits = profile?.reduce((sum, units) => sum + units, 0) ?? null;
    return {
      model,
      dailyUnits: Number.isFinite(horizonUnits) ? horizonUnits! / horizon : null,
      horizonUnits: Number.isFinite(horizonUnits) ? horizonUnits : null,
      dailyProfile: Number.isFinite(horizonUnits) ? profile : null,
    };
  });
  // Calibration ranks the comparison models. Operational projections use the moving average.
  const selected = comparisonForecasts.find(({ model, dailyUnits }) => model.method === "moving_average" && dailyUnits !== null) ?? null;
  return {
    ...baseline,
    modelVersion: 3,
    observationStart: training[0]?.day ?? null,
    observationEnd: training.at(-1)?.day ?? null,
    weightedMovingAverage: comparisonForecasts.find(({ model }) => model.method === "weighted_moving_average")!,
    exponentialSmoothing: comparisonForecasts.find(({ model }) => model.method === "exponential_smoothing")!,
    comparisonForecasts,
    selected,
    confidence: assessConfidence(dailyDemand, baseline, backtest, selected?.model.id),
    backtest,
  };
}
