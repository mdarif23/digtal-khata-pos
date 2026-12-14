import api from "@/api/axios";
import { isAxiosError } from "axios";
import type { StockFilters, StockRow } from "@/features/inventory-health/inventoryHealth.api";

export const planningWindows = [7, 14, 30, 60, 90] as const;
export type PlanningDays = typeof planningWindows[number];
export interface ForecastOptions { window: PlanningDays; horizon: PlanningDays }

export type ConfidenceLevel = "insufficient_data" | "low" | "medium";
export type Urgency = "critical" | "high" | "medium" | "healthy" | "unknown";
export type RecommendationStatus = "needs_review" | "order_now" | "order_later" | "monitor";
export type ForecastMethod = "naive" | "moving_average" | "weighted_moving_average" | "exponential_smoothing" |
  "seasonal_weekly" | "intermittent_sba" | "launch_assumption" | "business_adjusted";

export interface Confidence {
  level: ConfidenceLevel;
  reasons: string[];
  evidence: { eligibleShare: number; nonzeroDays: number; evaluationFolds: number; wape: number | null };
}
export interface Estimate {
  model: { method: ForecastMethod };
  dailyUnits: number | null;
  horizonUnits: number | null;
  dailyProfile?: number[] | null;
}
interface ForecastSummary { horizon: number; selected: Estimate | null; confidence: Confidence }

export interface DemandSeries {
  asOf: string;
  forecastRefreshedAt?: string;
  timezone: string;
  forecastStart: string;
  days: {
    day: string;
    availability: "in_stock" | "stockout" | "partial_stockout" | "before_first_stock" | "unknown";
    grossUnits: number | null;
    retainedUnits: number | null;
    restockedUnits: number | null;
  }[];
  forecast: ForecastSummary & {
    comparisonForecasts?: Estimate[];
    eligibleDays: number;
    minimumEligibleDays: number;
    observationStart: string | null;
    observationEnd: string | null;
    stockoutDays: number;
    unknownDays: number;
    backtest: {
      evaluation: { scoredFolds: number };
      methods: {
        model: { method: ForecastMethod };
        evaluation: { mae: number | null; rmse: number | null; wape: number | null; bias: number | null } | null;
      }[];
    };
  };
}

export interface Replenishment {
  forecastRefreshedAt?: string;
  availability: { onHand: number | null; expired: number; restricted?: number; reserved: number; sellable: number | null; available: number | null };
  forecast: ForecastSummary;
  stockout: { date: string; daysRemaining: number; timing: "current" | "projected" } | null;
  urgency: Urgency;
  coverageDays: number | null;
  projectedUnmetUnits: number | null;
  hasUnknownShelfLife: boolean;
  projectedInventory: { day: string; received: number; expired: number; pastCutoff?: number; demand: number; unmet: number; ending: number }[];
  inbound: {
    restricted?: number;
    kind: "purchase" | "transfer";
    sourceId: number;
    lineId: number;
    quantity: number;
    expectedDate: string | null;
    timing: "scheduled" | "undated" | "unconfirmed" | "overdue" | "outside_horizon";
  }[];
  leadTime: { source: "historical" | "configured" | "unknown"; days: number | null; full: { samples: number } };
  safetyStock: { method: "fixed" | "buffer_days" | "statistical" | "unconfigured"; units: number | null };
  recommendation: {
    status: RecommendationStatus;
    reason: string | null;
    reviewDays: number;
    protectionDays: number | null;
    reorderPoint: number | null;
    target: number | null;
    position: number | null;
    orderBy: string | null;
    stockoutBeforeNewReceipt: boolean;
    quantity: number | null;
    purchaseUnits: number | null;
    purchaseUnit: { label: string; baseUnitsPerUnit: number };
  };
}

async function loadVariant<T>(
  variantId: number, branch: number, resource: "demand" | "replenishment", options: ForecastOptions, signal: AbortSignal,
) {
  const { data } = await api.get<{ data: T }>(`/inventory-intelligence/variants/${variantId}/${resource}`, {
    params: options, headers: { "X-Location-Id": String(branch) }, signal,
  });
  return data.data;
}

export const getDemandForecast = (variantId: number, branch: number, options: ForecastOptions, signal: AbortSignal) =>
  loadVariant<DemandSeries>(variantId, branch, "demand", options, signal);

export const getReplenishment = (variantId: number, branch: number, options: ForecastOptions, signal: AbortSignal) =>
  loadVariant<Replenishment>(variantId, branch, "replenishment", options, signal);

export interface ForecastRow {
  stock: StockRow;
  forecast: ForecastSummary | null;
  plan: ForecastSummaryPlan | null;
  failed: boolean;
}

type ForecastSummaryPlan = Pick<Replenishment, "availability" | "stockout" | "coverageDays"> & {
  hasProjection: boolean; recommendation: Pick<Replenishment["recommendation"], "status" | "orderBy" | "quantity">;
};
type ForecastSummaryRow = Pick<ForecastRow, "forecast" | "plan"> & { variantId: number };

async function legacyForecastRows(rows: StockRow[], options: ForecastOptions, canPlan: boolean, signal: AbortSignal) {
  const results: ForecastRow[] = [];
  for (let start = 0; start < rows.length; start += 4) {
    signal.throwIfAborted();
    results.push(...await Promise.all(rows.slice(start, start + 4).map(async (stock): Promise<ForecastRow> => {
      try {
        if (!canPlan) {
          const { forecast } = await getDemandForecast(stock.variantId, stock.locationId, options, signal);
          return { stock, forecast, plan: null, failed: false };
        }
        const plan = await getReplenishment(stock.variantId, stock.locationId, options, signal);
        return { stock, forecast: plan.forecast, plan: { ...plan, hasProjection: plan.projectedInventory.length > 0 }, failed: false };
      } catch {
        signal.throwIfAborted();
        return { stock, forecast: null, plan: null, failed: true };
      }
    })));
  }
  return results;
}

/** Fetch a scoped summary per location and keep the catalog's page order. */
export async function getForecastRows(rows: StockRow[], options: ForecastOptions, canPlan: boolean, signal: AbortSignal) {
  const groups = new Map<number, StockRow[]>();
  for (const row of rows) {
    const group = groups.get(row.locationId);
    if (group) group.push(row);
    else groups.set(row.locationId, [row]);
  }
  const batches = [...groups];
  const enriched = new Map<StockRow, ForecastRow>();
  for (let start = 0; start < batches.length; start += 4) {
    signal.throwIfAborted();
    await Promise.all(batches.slice(start, start + 4).map(async ([locationId, batch]) => {
      try {
        const { data } = await api.post<{ data: ForecastSummaryRow[] }>("/inventory-intelligence/forecast-summary",
          { variantIds: [...new Set(batch.map(({ variantId }) => variantId))] },
          { params: options, headers: { "X-Location-Id": String(locationId) }, signal });
        const byId = new Map(data.data.map((row) => [row.variantId, row]));
        for (const stock of batch) {
          const summary = byId.get(stock.variantId);
          enriched.set(stock, { stock, forecast: summary?.forecast ?? null, plan: summary?.plan ?? null, failed: !summary });
        }
      } catch (error) {
        signal.throwIfAborted();
        if (isAxiosError(error) && error.response?.status === 404) {
          for (const row of await legacyForecastRows(batch, options, canPlan, signal)) enriched.set(row.stock, row);
          return;
        }
        for (const stock of batch) enriched.set(stock, { stock, forecast: null, plan: null, failed: true });
      }
    }));
  }
  return rows.map((stock) => enriched.get(stock)!);
}

export async function checkInventoryExport(filters: StockFilters, signal: AbortSignal) {
  // Use the existing server-side inventory export permission and plan gate.
  await api.head("/inventory-health/export", { params: filters, signal });
}
