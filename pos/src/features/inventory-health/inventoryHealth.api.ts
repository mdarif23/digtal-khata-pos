import api from "@/api/axios";
import { getErrorMessage } from "@/utils/getErrorMessage";

export const movementStatuses = [
  "dead_stock", "at_risk", "slow_moving", "never_sold", "healthy",
  "fast_moving", "new_product", "out_of_stock", "insufficient_data",
] as const;

export type MovementStatus = typeof movementStatuses[number];
export type LocationScope = number | "all";
export type StockRisk = "reserved" | "expired" | "data_quality";
export type StockSort = "name" | "available" | "lastSale" | "cost";

export interface StockFilters {
  locationId: LocationScope;
  search?: string;
  classification?: MovementStatus;
  categoryId?: number;
  brandId?: number;
  risk?: StockRisk;
  sort: StockSort;
  direction: "asc" | "desc";
}

interface Scope {
  asOf: string;
  timezone: string;
  currency: string;
  locationIds: number[];
}

export interface HealthSummary extends Scope {
  variantLocationCount: number;
  movementCounts: Record<MovementStatus, number>;
  dataQuality: { unpricedRows: number; inconsistentRows: number; incompleteSalesRows: number };
  valuation: {
    knownInventoryCost: string;
    deadStockCapital: string;
    deadStockCapitalPercentage: number | null;
    neverSoldCapital: string;
    pricedStockRows: number;
    stockedRows: number;
  } | null;
}

export interface StockRow {
  variantId: number;
  variantName: string;
  sku: string;
  categoryName: string | null;
  brandName: string | null;
  locationId: number;
  locationName: string;
  unitLabel: string | null;
  classification: MovementStatus;
  reason: string;
  onHand: number | null;
  available: number;
  reserved: number;
  expired: number;
  dataIssue: boolean;
  lastSoldAt: string | null;
  daysSinceLastSale: number | null;
  stockCost: string | null;
  deadStockCapital: string | null;
}

export interface StockPage extends Scope {
  total: number;
  page: number;
  limit: number;
  canViewCost: boolean;
  rows: StockRow[];
  categories: { id: number; name: string }[];
  brands: { id: number; name: string }[];
}

export interface VariantHealth extends Scope {
  variantId: number;
  variantName: string;
  sku: string;
  barcode: string | null;
  categoryName: string | null;
  brandName: string | null;
  unitLabel: string | null;
  canViewCost: boolean;
  sellingPrice: string;
  soldByWeight: boolean;
  locations: {
    locationId: number;
    locationName: string;
    clearanceEligible: boolean;
    classification: MovementStatus;
    reason: string;
    rules: { slowDays: number; atRiskDays: number; deadDays: number; newDays: number; neverSoldDays: number; lookbackDays: number };
    onHand: number | null;
    expired: number;
    onlineReserved: number;
    cardReserved: number;
    available: number;
    lastSoldAt: string | null;
    daysSinceLastSale: number | null;
    netSalesQuantity: number;
    observationDays: number | null;
    averageDailySales: number | null;
    coverageDays: number | null;
    dataQuality: { stockMismatch: boolean; incompleteSales: boolean; unpricedQuantity: number };
    valuation: { knownInventoryCost: string; applicableKnownCost: string; deadStockCapital: string } | null;
  }[];
  batches: {
    id: number;
    locationId: number;
    batchNumber: string;
    remainingQuantity: number;
    expiryDate: string | null;
    unitCost: string | null;
    totalBatches: number;
  }[];
}

async function readHealth<T>(path: string, params: object, signal: AbortSignal): Promise<T> {
  const response = await api.get<{ data: T }>(`/inventory-health/${path}`, { params, signal });
  return response.data.data;
}

export const getHealthSummary = (locationId: LocationScope, signal: AbortSignal) =>
  readHealth<HealthSummary>("summary", { locationId }, signal);

export const getStockWorklist = (filters: StockFilters, page: number, limit: number, signal: AbortSignal) =>
  readHealth<StockPage>("products", { ...filters, page, limit }, signal);

export const getVariantHealth = (variantId: number, locationId: LocationScope, signal: AbortSignal) =>
  readHealth<VariantHealth>(`products/${variantId}`, { locationId }, signal);

export async function downloadHealthExport(filters: StockFilters, signal: AbortSignal) {
  try {
    const response = await api.get<Blob>("/inventory-health/export", { params: filters, responseType: "blob", signal });
    if (signal.aborted) return;
    const url = URL.createObjectURL(response.data);
    const link = document.createElement("a");
    link.href = url;
    link.download = `inventory-health-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    const body = (error as { response?: { data?: unknown } })?.response?.data;
    let message = getErrorMessage(error);
    if (body instanceof Blob) {
      const payload = await body.text().then((text) => JSON.parse(text) as { message?: string }).catch(() => null);
      message = payload?.message ?? message;
    }
    throw new Error(message);
  }
}
