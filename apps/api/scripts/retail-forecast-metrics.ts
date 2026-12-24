import type { calculateDemandForecast } from "../src/modules/demandAnalytics/forecasting.calculations.js";

interface Totals {
  candidates: number;
  forecasted: number;
  historyDays: number;
  completeHoldouts: number;
  scored: number;
  scoreableUnits: number;
  scoredUnits: number;
  absoluteError: number;
  signedError: number;
  baselineAbsoluteError: number;
  formerAutomaticAbsoluteError: number;
  zeroActual: number;
  methods: Record<string, number>;
}

export function forecastValidationMetrics(window: number) {
  const groups = new Map<string, Totals>();
  function bucket(name: string) {
    let totals = groups.get(name);
    if (!totals) {
      totals = { candidates: 0, forecasted: 0, historyDays: 0, completeHoldouts: 0, scored: 0, scoreableUnits: 0,
        scoredUnits: 0, absoluteError: 0, signedError: 0, baselineAbsoluteError: 0, formerAutomaticAbsoluteError: 0,
        zeroActual: 0, methods: {} };
      groups.set(name, totals);
    }
    return totals;
  }

  return {
    add(horizon: number, dimensions: string[], result: ReturnType<typeof calculateDemandForecast>, actual: number | null) {
      const predicted = result.selected?.horizonUnits ?? null;
      const baseline = result.movingAverage.horizonUnits;
      const formerAutomatic = result.comparisonForecasts.find(({ model }) => model.id === result.backtest.selectedModel.id)?.horizonUnits;
      for (const dimension of dimensions) {
        const totals = bucket(`${horizon}/${dimension}`);
        totals.candidates++;
        totals.historyDays += result.eligibleDays;
        if (predicted !== null) {
          totals.forecasted++;
          const method = result.selected!.model.method;
          totals.methods[method] = (totals.methods[method] ?? 0) + 1;
        }
        if (actual === null) continue;
        totals.completeHoldouts++;
        totals.scoreableUnits += actual;
        if (predicted === null || baseline === null) continue;
        totals.scored++;
        totals.scoredUnits += actual;
        totals.zeroActual += Number(actual === 0);
        totals.absoluteError += Math.abs(predicted - actual);
        totals.signedError += predicted - actual;
        totals.baselineAbsoluteError += Math.abs(baseline - actual);
        totals.formerAutomaticAbsoluteError += Math.abs((formerAutomatic ?? baseline) - actual);
      }
    },
    report() {
      const ratio = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : null;
      return Object.fromEntries([...groups].map(([name, totals]) => [name, {
        ...totals,
        coverage: ratio(totals.forecasted, totals.candidates),
        eligibleHistoryShare: ratio(totals.historyDays, totals.candidates * window),
        scoredShare: ratio(totals.scored, totals.candidates),
        scoredUnitShare: ratio(totals.scoredUnits, totals.scoreableUnits),
        mae: ratio(totals.absoluteError, totals.scored),
        wape: ratio(totals.absoluteError, totals.scoredUnits),
        bias: ratio(totals.signedError, totals.scoredUnits),
        movingAverageWape: ratio(totals.baselineAbsoluteError, totals.scoredUnits),
        formerAutomaticWape: ratio(totals.formerAutomaticAbsoluteError, totals.scoredUnits),
      }]));
    },
  };
}
