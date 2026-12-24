import api from "@/api/axios";
import type { ForecastOptions, Urgency } from "./inventoryIntelligence.api";

export const purchasePlannerPath = "/inventory-intelligence/purchase-planning";
export const planningSelectionLimit = 12;

export interface SupplierOffer {
  supplierId: number;
  supplierName: string;
  minimumOrderValue: number | null;
  targetOrderValue: number | null;
  unitPrice: number | null;
  priceSource: "catalog_quote" | "observed_quote" | "accepted_receipt" | null;
  priceDate: string | null;
  receiptBaseCost: number | null;
  landedBaseCost: number | null;
  suggestedQuantity: number | null;
  unit?: { label: string; factor: number; multiple: number };
  minimumQuantity?: number | null;
  estimatedTotal?: number | null;
  availabilityRecent?: boolean;
  availabilityCheckedOn?: string | null;
  quoteValidThrough?: string | null;
  hasExpiredCatalogQuote?: boolean;
  quotation?: { requestId: number; reference: string } | null;
  exclusions?: string[];
  projectedCoverage?: number | null;
  qualityScore?: number | null;
  qualitySamples?: number | null;
  paymentTermDays?: number | null;
  advancePaymentPercent?: number | null;
  pendingUnits: number;
  leadDays: number | null;
  leadSource: "historical" | "configured" | "unknown";
  onTimeRate: number | null;
  deliverySamples: number;
  estimatedArrival: string | null;
  daysToStockout: number | null;
  stockoutDate: string | null;
  stockoutBeforeReceipt: boolean;
  urgency: Urgency;
  reason: string | null;
}

interface PlanningVariant {
  variantId: number;
  name: string;
  sku: string | null;
  onHand: number | null;
  forecastDemand: number | null;
  unit: { label: string; factor: number; multiple: number };
  alternatives: SupplierOffer[];
  available?: number | null;
  recommendedSupplierId: number | null;
  recommendationBasis?: string | null;
  forecastConfidence?: string;
  health?: { classification: string; reason: string; coverageDays: number | null } | null;
  expiringUnits?: number;
  demandSignal?: { requests: number; requestedUnits: number; interestedRequests: number } | null;
  split?: {
    total: number; fastOnlyTotal: number; immediateBaseUnits: number; routineBaseUnits: number;
    fastSupplier: string; routineSupplier: string; fastArrival: string; routineArrival: string;
  } | null;
}
interface SelectedLine { variantId: number; supplierId: number; quantity: number; unitPrice: number }
export interface Scenario {
  name: "full" | "budget" | "critical" | "priority";
  total: number;
  remainingBudget: number | null;
  selected: SelectedLine[];
  deferredVariantIds: number[];
  deferredStockoutRisks: number;
  unknownFreightSuppliers?: number;
}
export interface SupplierComparison { variants: PlanningVariant[]; scenarios: Scenario[]; currency: string }

interface ReviewedLine extends SelectedLine {
  name: string;
  sku: string | null;
  onHand: number | null;
  forecastDemand: number | null;
  unit: { label: string };
  suggestedQuantity: number;
  orderBy: string | null;
  priceSource: "catalog_quote" | "observed_quote" | "accepted_receipt" | "manual" | null;
}
export interface PurchaseDraft {
  draftToken: string;
  expiresAt: string;
  total: number;
  remainingBudget: number | null;
  groups: {
    supplierId: number; supplierName: string; items: ReviewedLine[]; total: number;
    estimatedArrival: string | null; minimumOrderValue: number | null; targetOrderValue: number | null;
    freight?: number | null; estimatedAdvance?: number | null;
  }[];
}
export interface ApprovedPlan {
  purchases: { id: number; purchaseOrderNumber: string }[];
  replayed: boolean;
}

export interface PlanOptions extends ForecastOptions {
  budget: number | null;
  deliveryDeadline?: string | null;
  requireAvailable?: boolean;
  priority?: "balanced" | "cost" | "reliability";
  safetyUnits?: number;
}
export interface DraftLine { variantId: number; supplierId: number; quantity?: number; unitPrice?: number; freight?: number }

async function planRequest<T>(locationId: number, action: string, input: object) {
  const { data } = await api.post<{ data: T }>(`/inventory-intelligence/purchase-plans/${action}`, input, {
    headers: { "X-Location-Id": String(locationId) },
  });
  return data.data;
}

export const compareSuppliers = (locationId: number, input: PlanOptions & { variantIds: number[] }) =>
  planRequest<SupplierComparison>(locationId, "compare", input);

export const previewDraft = (locationId: number, input: PlanOptions & { lines: DraftLine[] }) =>
  planRequest<PurchaseDraft>(locationId, "preview", input);

export const approveDraft = (locationId: number, draftToken: string) =>
  planRequest<ApprovedPlan>(locationId, "approve", { draftToken, approve: true });
