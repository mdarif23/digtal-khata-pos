import api from "@/api/axios";
import type { ForecastOptions, Replenishment } from "./inventoryIntelligence.api";

export type PlanningScope = ForecastOptions & { branch: number; variantId: number };
export type AdjustmentInput = { start: string; end: string; reason: string; value: number } & (
  { kind: "event"; name: string; scope: "variant" | "category" | "location"; annual: boolean; previousStart?: string; previousEnd?: string } |
  { kind: "override"; mode: "fixed" | "percent" | "manual" } |
  { kind: "launch"; safetyUnits: number; minimumUnits: number; initialPurchase: number; reviewDays: number }
);
interface HistoricalPeriod { eligibleDays: number; stockoutDays: number; dailyUnits: number | null }
export interface PlanningDetails {
  today: string;
  rules: (AdjustmentInput & { id: number; createdAt: string; createdBy: number | null })[];
  applied: { id: number; coveredDays: number; changedDays: number }[];
  history: { id: number; start: string; end: string; closingOnHand: number | null; event: HistoricalPeriod; baseline: HistoricalPeriod }[];
  interest: { requests: number; recordedUnits: number; interested: number; unconfirmed: number; withdrawn: number } | null;
  statisticalTotal: number | null;
  effectiveTotal: number | null;
}
export interface BalanceInput {
  sourceIds: number[]; transitDays: number; reviewDays: number; sourceSafetyUnits: number; destinationSafetyUnits: number; transferCost: number;
  comparePurchase?: boolean;
}
export interface StockBalance {
  currency: string;
  arrival: string;
  need: number | null;
  plannedIncoming: number;
  remaining: number | null;
  stockout: Replenishment["stockout"];
  destinationReason: string | null;
  transferCost: number;
  destinationAvailable: number | null;
  suggestedQuantity: number;
  estimatedTransferSpend: number;
  estimatedPurchaseDifference: number | null;
  purchaseAlternatives: { supplierId: number; supplierName: string; estimatedArrival: string; quantity: number; estimatedTotal: number | null }[];
  recommendations: { id: number; name: string; available: number | null; availableAfterDispatch: number | null;
    layers?: { batchId: number; batchNumber: string; quantity: number; expiryDate: string | null; until: string | null }[];
    surplus: number; reason: string | null; quantity: number; costPerUnit: number | null }[];
}

function requestScope({ branch, variantId, ...params }: PlanningScope) {
  return { path: `/inventory-intelligence/variants/${variantId}`, config: { params, headers: { "X-Location-Id": String(branch) } } };
}
export async function getForecastPlanning(scope: PlanningScope, signal: AbortSignal) {
  const { path, config } = requestScope(scope);
  const { data } = await api.get<{ data: PlanningDetails }>(`${path}/forecast-planning`, { ...config, signal });
  return data.data;
}
export async function saveForecastPlanning(scope: PlanningScope, adjustment: AdjustmentInput) {
  const { path, config } = requestScope(scope);
  await api.post(`${path}/forecast-planning`, adjustment, config);
}
export async function removeForecastPlanning(scope: PlanningScope, id: number) {
  const { path, config } = requestScope(scope);
  await api.delete(`${path}/forecast-planning/${id}`, config);
}
export async function checkStockBalance(scope: PlanningScope, input: BalanceInput) {
  const { path, config } = requestScope(scope);
  const { data } = await api.post<{ data: StockBalance }>(`${path}/stock-balance`, input, config);
  return data.data;
}
