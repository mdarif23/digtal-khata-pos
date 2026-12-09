import api from "@/api/axios";

export const forecastAlertKinds = ["forecast_stockout", "forecast_replenishment", "forecast_supplier_delay"] as const;
export type ForecastAlertKind = typeof forecastAlertKinds[number];
export interface ForecastJobSettings {
  enabled: boolean;
  alerts: ForecastAlertKind[];
  stockoutDays: number;
  cooldownHours: number;
  dailySummary: boolean;
  weeklySummary: boolean;
}
interface Counts {
  scanned: number;
  forecasted: number;
  stockouts: number;
  replenishment: number | null;
  supplierDelays: number | null;
}
export interface ForecastMonitor {
  schedulerEnabled: boolean;
  settings: ForecastJobSettings;
  timezone: string;
  running: boolean;
  lastCompletedAt: string | null;
  alerts: {
    kind: ForecastAlertKind; subject: string; title: string; detail: string; severity: "critical" | "warning";
    observedAt: string; variantId?: number; purchaseNumber?: string;
  }[];
  history: {
    runId: string; source: "manual" | "scheduled"; status: "running" | "completed" | "failed" | "interrupted";
    at: string; attempt: number; counts: Counts | null;
  }[];
}
const root = "/inventory-intelligence/forecast-jobs";
const headers = (locationId: number) => ({ "X-Location-Id": String(locationId) });

export async function getForecastMonitor(locationId: number, signal: AbortSignal) {
  const { data } = await api.get<{ data: ForecastMonitor }>(root, { headers: headers(locationId), signal });
  return data.data;
}
export async function refreshLocationForecast(locationId: number) {
  await api.post(`${root}/refresh`, undefined, { headers: headers(locationId) });
}
export async function saveForecastJobSettings(locationId: number, settings: ForecastJobSettings) {
  await api.put(`${root}/settings`, settings, { headers: headers(locationId) });
}
