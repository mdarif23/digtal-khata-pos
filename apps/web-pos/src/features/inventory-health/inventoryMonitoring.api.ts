import api from "@/api/axios";
import type { LocationScope, MovementStatus } from "./inventoryHealth.api";

export const alertLabels = {
  dead_stock: "New dead stock", dead_capital: "Rising dead stock capital", high_value_slow: "High-value slow stock",
  overstock: "Overstock", upcoming_expiry: "Upcoming expiry", expired: "Expired inventory",
  quarantine: "Quarantined batch", recall: "Recalled lot", markdown: "Clearance review", claim_due: "Supplier return deadline",
  declining_score: "Declining health score", transfer: "Stock transfer opportunities", purchase_overstock: "Purchases of excess stock",
} as const;
export type AlertKind = keyof typeof alertLabels;

export interface AlertSettings {
  enabled: AlertKind[]; cooldownHours: number; highValue: number; capitalIncreasePercent: number;
  coverageDays: number; expiryDays: number; scoreDrop: number; summary: "off" | "daily" | "weekly"; emailSummary: boolean;
}

export interface InventoryAlert {
  locationId: number; kind: AlertKind; subject: string; title: string; detail: string;
  variantId?: number; destinationId?: number; seenAt: string;
}

export const costMetrics = {
  inventoryValue: "Known inventory value", deadStockValue: "Dead stock capital", slowStockValue: "Slow and at-risk stock value",
  overstockValue: "Measured overstock value", expiryRiskValue: "Stock value expiring within 30 days",
} as const;

export type SnapshotPoint = Record<keyof typeof costMetrics, string | null> & {
  day: string; capturedAt: string | null; methodologyVersion: number | null;
  counts: Partial<Record<MovementStatus, number>> | null; partialCosts: boolean; locationCount: number;
  score: number | null; turnover: number | null;
};
export type TrendWindow = "30" | "90" | "180" | "365";

export async function getInventoryAlerts(locationId: LocationScope, signal: AbortSignal) {
  const response = await api.get<{ data: InventoryAlert[] }>("/inventory-health/alerts", { params: { locationId }, signal });
  return response.data.data;
}

export async function getInventoryTrends(locationId: LocationScope, days: TrendWindow, signal: AbortSignal) {
  const response = await api.get<{ data: { currency: string; timezone: string; points: SnapshotPoint[] } }>(
    "/inventory-health/trends", { params: { locationId, days }, signal },
  );
  return response.data.data;
}

export async function getAlertSettings(signal: AbortSignal) {
  const response = await api.get<{ data: AlertSettings }>("/inventory-health/alert-settings", { signal });
  return response.data.data;
}

export async function saveAlertSettings(settings: AlertSettings) {
  const response = await api.put<{ data: AlertSettings }>("/inventory-health/alert-settings", settings);
  return response.data.data;
}
