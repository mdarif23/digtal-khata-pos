import api from "@/api/axios";
import type { LocationScope } from "./inventoryHealth.api";

export interface PurchaseWarningLine {
  variantId: number;
  quantity: number;
  uomConversionId?: number | null;
}

interface PurchaseWarnings {
  currency: string;
  locationName: string | null;
  warnings: {
    variantId: number; variantName: string; unitLabel: string | null; reason: string;
    available: number; onOrder: number; inTransit: number; orderQuantity: number; projected: number;
    netSales: number; observationDays: number | null; coverageDays: number | null; currentExcess: number | null;
    lastSaleDays: number | null; projectedExcess: number | null; deadStockCapital: string | null;
  }[];
}

interface StockBalancing {
  targetDays: number;
  matrix?: { variantId: number; variantName: string; locationId: number; locationName: string; unitLabel: string | null;
    available: number; shortage: number; surplus: number; status: string; coverageDays: number | null }[];
  matrixTotal?: number;
  proposals: {
    variantId: number; variantName: string; unitLabel: string | null; quantity: number;
    fromId: number; fromName: string; toId: number; toName: string; sourceFree: number;
    destinationFree: number; destinationIncoming: number; destinationDailySales: number;
  }[];
}

export async function getPurchaseWarnings(items: PurchaseWarningLine[], signal: AbortSignal) {
  const { data } = await api.post<{ data: PurchaseWarnings | null }>("/inventory-health/purchase-warnings", { items }, { signal });
  return data.data;
}

export async function getStockBalancing(locationId: LocationScope, signal: AbortSignal) {
  const { data } = await api.get<{ data: StockBalancing }>("/inventory-health/stock-balancing", {
    params: { locationId }, signal,
  });
  return data.data;
}

export function clearancePromotionLink(variantId: number, locationId: number, discountPercent?: number) {
  const params = new URLSearchParams({ clearanceVariant: String(variantId), locationId: String(locationId) });
  if (discountPercent !== undefined) params.set("discountPercent", String(discountPercent));
  return `/pricing/promotions?${params}`;
}
