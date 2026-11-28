/**
 * Product Demand Tracker — shared types (Phase 1: quick demand recording).
 * Mirrors ezPosBackend/src/modules/demandTracker/demand.schemas.ts — the
 * backend stays authoritative; these only type the API envelope client-side.
 */

export type DemandStatus =
  | "new"
  | "under_review"
  | "approved"
  | "ordered"
  | "partially_received"
  | "available"
  | "rejected"
  | "dismissed";

export type DemandLevel = "new" | "potential" | "high" | "very_high";

export type AvailabilityClass =
  | "catalog_missing"
  | "out_of_stock_here"
  | "unavailable_here"
  | "inactive"
  | "in_stock_here";

export type InterestStatus =
  | "none"
  | "interested"
  | "wants_notification"
  | "no_longer_interested";

export interface DemandSummary {
  id: number;
  name: string;
  status: DemandStatus;
  level: DemandLevel;
  availabilityClass: AvailabilityClass | null;
  categoryId: number | null;
  brandId: number | null;
  modelSpec: string | null;
  productId: number | null;
  variantId: number | null;
  linkedPurchaseId: number | null;
  requestCount: number;
  uniqueCustomerCount: number;
  anonymousRequestCount: number;
  totalRequestedQuantity: number;
  confirmedInterestCount: number;
  estimatedBudgetMax: number | null;
  firstRequestedAt: string | null;
  lastRequestedAt: string | null;
  createdAt: string | null;
}

export interface DemandRequestDto {
  id: number;
  demandId: number;
  locationId: number;
  customerId: number | null;
  customerName: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  quantity: number;
  estimatedBudget: number | null;
  notes: string | null;
  interestStatus: InterestStatus;
  source: string;
  recordedBy: number;
  createdAt: string | null;
}

export interface CatalogCandidate {
  productId: number;
  productName: string;
  variantId: number;
  sku: string;
  variantStatus: string;
  productStatus: string;
  isDefault: boolean;
  quantityHere: number;
  quantityElsewhere: number;
}

export interface DemandMatchSuggestion {
  id: number;
  name: string;
  status: DemandStatus;
  requestCount: number;
  score: number;
}

export interface CreateDemandRequestPayload {
  name: string;
  quantity?: number;
  categoryId?: number | null;
  brandId?: number | null;
  modelSpec?: string;
  customerId?: number | null;
  customerName?: string;
  contactPhone?: string;
  contactEmail?: string;
  estimatedBudget?: number;
  notes?: string;
  interestStatus?: InterestStatus;
  clientToken?: string;
  source?: "pos_quick" | "dashboard";
}

export interface CreateDemandRequestResult {
  request: DemandRequestDto;
  demand: DemandSummary;
  /** True when the request joined an existing demand (same product). */
  aggregated: boolean;
  /** True when a replayed client token returned the original request. */
  replayed: boolean;
  availability: {
    class: AvailabilityClass;
    matched: CatalogCandidate | null;
    candidates: CatalogCandidate[];
  };
  suggestions: DemandMatchSuggestion[];
}

export interface DemandListRow {
  id: number;
  name: string;
  status: DemandStatus;
  availabilityClass: AvailabilityClass | null;
  categoryId: number | null;
  categoryName: string | null;
  brandId: number | null;
  brandName: string | null;
  modelSpec: string | null;
  productId: number | null;
  variantId: number | null;
  requestCount: number;
  uniqueCustomerCount: number;
  anonymousRequestCount: number;
  totalRequestedQuantity: number;
  confirmedInterestCount: number;
  estimatedBudgetMax: number | null;
  firstRequestedAt: string | null;
  lastRequestedAt: string | null;
  level: DemandLevel;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}
