import { dailyVelocity } from "./demandAnalytics.calculations.js";

// Order also defines the default parameter and the preference on a tie.
export const forecastModels = [
  { id: "moving_average", method: "moving_average" },
  { id: "naive", method: "naive" },
  { id: "weighted_linear", method: "weighted_moving_average", weightPower: 1 },
  { id: "weighted_quadratic", method: "weighted_moving_average", weightPower: 2 },
  { id: "smoothing_05", method: "exponential_smoothing", alpha: 0.5 },
  { id: "smoothing_02", method: "exponential_smoothing", alpha: 0.2 },
  { id: "smoothing_08", method: "exponential_smoothing", alpha: 0.8 },
  { id: "seasonal_weekly", method: "seasonal_weekly" },
  { id: "sba_01", method: "intermittent_sba", alpha: 0.1 },
] as const;

export type ForecastModel = typeof forecastModels[number];
export type ForecastMethod = ForecastModel["method"];
export const forecastMethods = ["moving_average", "naive", "weighted_moving_average", "exponential_smoothing",
  "seasonal_weekly", "intermittent_sba"] as const;

export function forecastTrainingLength(window: number) {
  return Math.max(56, window);
}

export function fitForecastProfile(
  model: ForecastModel, history: readonly (number | null)[], window: number, horizon: number,
): number[] | null {
  if (model.method === "seasonal_weekly") {
    if (history.length < 56) return null;
    const weekdays = Array.from({ length: 7 }, (_, weekday) =>
      history.filter((units, index) => index % 7 === (history.length + weekday) % 7 && units !== null) as number[]);
    if (weekdays.some((values) => values.length < 6 || values.filter((units) => units > 0).length < 2)) return null;
    const rates = weekdays.map((values) => values.reduce((sum, units) => sum + units / values.length, 0));
    return Array.from({ length: horizon }, (_, day) => rates[day % 7]!);
  }
  const rate = fitForecastModel(model, history.slice(-window));
  return rate === null ? null : Array.from({ length: horizon }, () => rate);
}

/** Use calendar positions for recency, leaving excluded observations unobserved. */
export function fitForecastModel(model: ForecastModel, dailyDemand: readonly (number | null)[]): number | null {
  const observed = dailyDemand.filter((units) => units !== null);
  switch (model.method) {
    case "naive":
      return observed.at(-1) ?? null;
    case "moving_average":
      return dailyVelocity(observed.reduce((sum, units) => sum + units, 0), observed.length);
    case "weighted_moving_average": {
      let totalWeight = 0;
      let level = 0;
      for (const [index, units] of dailyDemand.entries()) {
        if (units === null) continue;
        const weight = (index + 1) ** model.weightPower;
        totalWeight += weight;
        level += (units - level) * (weight / totalWeight);
      }
      return totalWeight > 0 ? level : null;
    }
    case "exponential_smoothing": {
      // Initialize at the first eligible observation and carry the level through gaps.
      let level: number | null = null;
      for (const units of observed) {
        level = level === null ? units : level + model.alpha * (units - level);
      }
      return level;
    }
    case "seasonal_weekly":
      return null;
    case "intermittent_sba": {
      if (dailyDemand.length < 30 || observed.length !== dailyDemand.length) return null;
      const sales = observed.flatMap((units, index) => units > 0 ? [{ units, index }] : []);
      if (sales.length < 4 || sales.length > observed.length / 2) return null;
      let size = sales[0]!.units;
      let interval = sales[1]!.index - sales[0]!.index;
      for (let i = 1; i < sales.length; i++) {
        size += model.alpha * (sales[i]!.units - size);
        interval += model.alpha * (sales[i]!.index - sales[i - 1]!.index - interval);
      }
      return (1 - model.alpha / 2) * size / interval;
    }
  }
}
