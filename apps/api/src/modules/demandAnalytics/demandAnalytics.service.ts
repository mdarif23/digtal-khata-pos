import { calculateBaselines, prepareDemandDay } from "./demandAnalytics.calculations.js";
import type { DemandWindow, ForecastHorizon } from "./demandAnalytics.calculations.js";
import { readDemandEvidence } from "./demandAnalytics.query.js";
import { forecastHistoryDays } from "./forecasting.backtest.js";
import { calculateDemandForecast } from "./forecasting.calculations.js";
import { applyForecastPlanning, calendarDay } from "./forecastPlanning.calculations.js";
import { readForecastAdjustments, readForecastAdjustmentsByVariant } from "./forecastPlanning.store.js";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";

type DemandAnalytics = ReturnType<typeof buildSeries> & { forecast: ReturnType<typeof calculateBaselines> };

export async function loadDemandAnalytics(
  businessId: number,
  locationId: number,
  variantIds: number[],
  window: DemandWindow,
  horizon: ForecastHorizon,
  client?: Parameters<typeof readDemandEvidence>[4],
) {
  const results = new Map<number, DemandAnalytics>();
  const uniqueIds = [...new Set(variantIds)];
  const batchSize = 200;
  for (let start = 0; start < uniqueIds.length; start += batchSize) {
    const rows = await readDemandEvidence(businessId, locationId, uniqueIds.slice(start, start + batchSize), window, client);
    for (const [variantId, evidence] of Object.entries(Object.groupBy(rows, (row) => row.variantId))) {
      if (evidence?.length) {
        const series = buildSeries(locationId, evidence);
        results.set(Number(variantId), { ...series, forecast: calculateBaselines(series.days, window, horizon) });
      }
    }
  }
  return results;
}

export async function loadDemandForecast(
  businessId: number,
  locationId: number,
  variantId: number,
  window: DemandWindow,
  horizon: ForecastHorizon,
  client?: Parameters<typeof readDemandEvidence>[4],
  allowScheduled = client === undefined,
) {
  const batch = await loadStatisticalForecasts(businessId, locationId, [variantId], window, horizon, client, allowScheduled);
  const series = batch[0];
  return series ? resolveDemandForecast(businessId, series, horizon, client) : null;
}

type StatisticalSeries = Awaited<ReturnType<typeof buildStatisticalForecasts>>[number];
const scheduledForecasts = new Map<string, StatisticalSeries>();
const maximumCachedForecasts = 2_000;
const scheduledKey = (businessId: number, locationId: number, variantId: number) => `${businessId}:${locationId}:${variantId}`;

export function rememberScheduledForecasts(businessId: number, forecasts: readonly StatisticalSeries[]) {
  for (const forecast of forecasts) {
    const key = scheduledKey(businessId, forecast.locationId, forecast.variantId);
    scheduledForecasts.delete(key);
    scheduledForecasts.set(key, forecast);
    if (scheduledForecasts.size > maximumCachedForecasts) scheduledForecasts.delete(scheduledForecasts.keys().next().value!);
  }
}

export async function loadStatisticalForecasts(
  businessId: number, locationId: number, variantIds: number[], window: DemandWindow, horizon: ForecastHorizon,
  client: Parameters<typeof readDemandEvidence>[4], allowScheduled: boolean,
) {
  const scheduled = allowScheduled && window === 30 && horizon === 30
    ? variantIds.flatMap((id) => scheduledForecasts.get(scheduledKey(businessId, locationId, id)) ?? []) : [];
  if (!scheduled.length) return buildStatisticalForecasts(businessId, locationId, variantIds, window, horizon, client);
  const eligible = await (client ?? db).execute<{ id: number; day: string; asOf: string; timezone: string }>(sql`
    SELECT v.id, (statement_timestamp() AT TIME ZONE b.timezone)::date::text AS day,
      statement_timestamp()::text AS "asOf", b.timezone
    FROM businesses b JOIN product_variants v ON v.business_id=b.id
    JOIN products p ON p.business_id=b.id AND p.id=v.product_id
    WHERE b.id=${businessId} AND v.id=ANY(${sql.param(scheduled.map(({ variantId }) => variantId))}::int[])
      AND v.status IS DISTINCT FROM 'deleted' AND p.status IS DISTINCT FROM 'deleted'
  `);
  const byId = new Map(eligible.rows.map((row) => [row.id, row]));
  const hits = new Map(scheduled.flatMap((forecast) => {
    const clock = byId.get(forecast.variantId);
    if (!clock || clock.day !== forecast.forecastStart || clock.timezone !== forecast.timezone) return [];
    const age = Date.parse(clock.asOf) - Date.parse(forecast.forecastRefreshedAt);
    if (age < 0 || age >= 6 * 3_600_000) return [];
    return [[forecast.variantId, { ...forecast, asOf: new Date(clock.asOf).toISOString() }] as const];
  }));
  const missing = variantIds.filter((id) => !hits.has(id));
  const fresh = missing.length ? await buildStatisticalForecasts(businessId, locationId, missing, window, horizon, client) : [];
  const anchor = fresh[0];
  if (anchor && [...hits.values()].some((forecast) => forecast.forecastStart !== anchor.forecastStart || forecast.timezone !== anchor.timezone)) {
    return buildStatisticalForecasts(businessId, locationId, variantIds, window, horizon, client);
  }
  for (const forecast of fresh) hits.set(forecast.variantId, forecast);
  return variantIds.flatMap((id) => {
    const forecast = hits.get(id);
    return forecast ? { ...forecast, asOf: anchor?.asOf ?? forecast.asOf } : [];
  });
}

export async function buildStatisticalForecasts(
  businessId: number, locationId: number, variantIds: number[], window: DemandWindow, horizon: ForecastHorizon,
  client?: Parameters<typeof readDemandEvidence>[4],
) {
  const evidence = await readDemandEvidence(businessId, locationId, variantIds, forecastHistoryDays(window, horizon), client);
  return Object.values(Object.groupBy(evidence, (row) => row.variantId)).flatMap((rows) => {
    if (!rows?.length) return [];
    const series = buildSeries(locationId, rows);
    return [{ ...series, forecastRefreshedAt: series.asOf, days: series.days.slice(-window),
      statistical: calculateDemandForecast(series.days, window, horizon) }];
  });
}

export async function resolveDemandForecast(
  businessId: number, { statistical, ...series }: StatisticalSeries, horizon: ForecastHorizon,
  client?: Parameters<typeof readDemandEvidence>[4],
) {
  const rules = await readForecastAdjustments(
    businessId, series.locationId, series.variantId, series.forecastStart, calendarDay(series.forecastStart, horizon - 1), client,
  );
  return withForecastPlanning({ statistical, ...series }, horizon, rules);
}

export async function resolveForecastBatch(
  businessId: number, locationId: number, batch: readonly StatisticalSeries[], horizon: ForecastHorizon,
  client: Parameters<typeof readForecastAdjustmentsByVariant>[5],
) {
  const first = batch[0];
  if (!first) return [];
  const rules = await readForecastAdjustmentsByVariant(businessId, locationId, batch.map(({ variantId }) => variantId),
    first.forecastStart, calendarDay(first.forecastStart, horizon - 1), client);
  return batch.map((series) => withForecastPlanning(series, horizon, rules.get(series.variantId) ?? []));
}

function withForecastPlanning(
  { statistical, ...series }: StatisticalSeries, horizon: ForecastHorizon,
  rules: Awaited<ReturnType<typeof readForecastAdjustments>>,
) {
  const planning = applyForecastPlanning(statistical.selected?.dailyProfile ?? null, series.forecastStart, horizon, rules);
  const adjusted = planning.total !== null && planning.applied.some(({ changedDays }) => changedDays > 0);
  const method = planning.launch ? "launch_assumption" : "business_adjusted";
  const selected = adjusted ? {
    model: { id: method, method }, dailyUnits: planning.dailyUnits, horizonUnits: planning.total,
    dailyProfile: planning.days.map((units) => units!),
  } : statistical.selected;
  return {
    ...series,
    forecast: {
      ...statistical, selected, statistical: statistical.selected,
      confidence: adjusted ? { ...statistical.confidence, level: "low" as const, reasons: ["business_assumptions"] } : statistical.confidence,
      planning: planning.applied.length ? planning : null,
    },
  };
}

function buildSeries(
  locationId: number,
  evidence: Awaited<ReturnType<typeof readDemandEvidence>>,
) {
  const { variantId, timezone, asOf, forecastStart } = evidence[0]!;
  const days = evidence.map(prepareDemandDay);
  return {
    variantId,
    locationId,
    timezone,
    asOf,
    forecastStart,
    days,
  };
}
