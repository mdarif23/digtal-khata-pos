import api from "@/api/axios";

export const forecastHorizons = ["7","14","30","60","90","180","12m"] as const;
export type ForecastHorizon = (typeof forecastHorizons)[number];
export type ForecastRow = { opening: string; inflow: string; outflow: string; net: string; closing: string };
export type ForecastEvent = {
  id: string; date: string; category: string; direction: "in" | "out"; amount: string;
  confidence: "recorded" | "confirmed" | "estimated"; reference: string; basis: string;
};
export type CashForecast = {
  modelVersion: string; cutoffAt: string; origin: string; timezone: string; currency: string;
  horizon: ForecastHorizon; from: string; to: string; opening: string | null;
  daily: (ForecastRow & { date: string })[];
  monthly: (ForecastRow & { month: string; from: string; to: string })[];
  events: ForecastEvent[];
  excluded: { count: number; amount: string; currency: string; direction: "in" | "out"; reason: string }[];
  assumptions: string[];
  confidence: {
    level: "unavailable" | "limited" | "supported";
    reasons: string[]; historyDays: number; activeSalesDays: number;
    collections: { samples: number; medianDays: number | null };
    supplierPayments: { samples: number; medianDays: number | null };
  };
};
type ForecastSummary = { id: number; cutoffAt: string; originDate: string; horizon: ForecastHorizon; modelVersion: string };
export type ForecastSnapshot = ForecastSummary & { forecast: CashForecast };
export type ErrorMetrics = { samples: number; mae: string; bias: string; wapePercent: number | null };
type Comparison = {
  status: "pending" | "unavailable" | "partial" | "complete";
  rows: {
    date: string; forecastInflow: string; actualInflow: string; forecastOutflow: string; actualOutflow: string;
    forecastClosing: string; actualClosing: string; closingError: string;
  }[];
  metrics: { inflow: ErrorMetrics | null; outflow: ErrorMetrics | null; closing: ErrorMetrics | null } | null;
};
type CashSalesBacktest = {
  currency: string; actualThrough: string;
  rows: { origin: string; date: string; actual: string; weekday: string; baseline: string }[];
  weekday: ErrorMetrics | null; baseline: ErrorMetrics | null;
};
const path = "/finance/forecasts";

export async function fetchCashForecast(horizon: ForecastHorizon) {
  return (await api.get<CashForecast>(path,{ params: { horizon } })).data;
}
export async function saveForecastSnapshot(horizon: ForecastHorizon, requestId: string) {
  return (await api.post<ForecastSnapshot>(`${path}/snapshots`,{ horizon,requestId })).data;
}
export async function fetchForecastSnapshots(beforeId?: number) {
  return (await api.get<{ rows: ForecastSummary[] }>(`${path}/snapshots`,{ params: { beforeId } })).data.rows;
}
export async function fetchForecastSnapshot(id: number) {
  return (await api.get<ForecastSnapshot>(`${path}/snapshots/${id}`)).data;
}
export async function compareForecastSnapshot(id: number) {
  return (await api.get<Comparison>(`${path}/snapshots/${id}/comparison`)).data;
}
export async function backtestCashSales() {
  return (await api.get<CashSalesBacktest>(`${path}/backtest`)).data;
}
