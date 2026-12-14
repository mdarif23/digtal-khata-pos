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

export type DemandTrend = "increasing" | "decreasing" | "stable";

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
  /** Set when this demand was folded into a survivor (merge). */
  mergedIntoId?: number | null;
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
  notificationSentAt: string | null;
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
  locationsCount: number;
  level: DemandLevel;
  trend: DemandTrend;
}

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface DemandDashboardStats {
  totalDemands: number;
  totalRequests: number;
  totalPotentialQuantity: number;
  uniqueCustomers: number;
  highDemand: number;
  awaitingReview: number;
  approved: number;
  ordered: number;
  partiallyReceived: number;
  available: number;
}

export interface DemandRequestRow {
  id: number;
  quantity: number;
  customerId: number | null;
  customerName: string | null;
  customerPhone: string | null;
  anonymousName: string | null;
  contactPhone: string | null;
  estimatedBudget: number | null;
  notes: string | null;
  interestStatus: InterestStatus;
  source: string;
  locationId: number;
  locationName: string | null;
  recordedByName: string | null;
  notificationSentAt: string | null;
  createdAt: string | null;
}

export interface DemandStatusHistoryRow {
  id: number;
  fromStatus: string | null;
  toStatus: string;
  reason: string | null;
  changedByName: string | null;
  createdAt: string | null;
}

export interface DemandDetail {
  demand: DemandSummary;
  requests: DemandRequestRow[];
  requestsTotal: number;
  history: DemandStatusHistoryRow[];
  stockByLocation:
    | { locationId: number; locationName: string; quantity: number }[]
    | null;
  trend: DemandTrend;
  purchaseSuggestion: PurchaseSuggestion | null;
  supplierHints: SupplierHint[] | null;
  linkedPurchase: LinkedPurchase | null;
}

export interface DemandSettings {
  businessId: number;
  potentialThreshold: number;
  highThreshold: number;
  veryHighThreshold: number;
  ownerNotificationsEnabled: boolean;
  staleReviewDays: number;
}

export interface PurchaseSuggestion {
  potentialQuantity: number;
  stockNow: number;
  outstandingOnOrder: number;
  soldLast30Days: number;
  suggestedQuantity: number;
}

export interface SupplierHint {
  supplierId: number | null;
  supplierName: string | null;
  lastPurchasePrice: number;
  lastPurchaseDate: string | null;
  totalReceived: number;
  leadTimeDays: number | null;
  priceHistory: number[];
}

export interface LinkedPurchase {
  id: number;
  purchaseOrderNumber: string;
  status: string;
  supplierName: string | null;
}

export interface NotifyCustomersOutcome {
  requestId: number;
  customerId: number | null;
  recipient: string | null;
  status: "sent" | "failed" | "skipped";
  reason: string | null;
  marked: boolean;
}

export interface NotifyCustomersResult {
  outcomes: NotifyCustomersOutcome[];
  sent: number;
  failed: number;
  skipped: number;
}

export interface DemandAnalyticsResult {
  totals: { requests: number; uniqueDemands: number; uniqueCustomers: number; potentialQuantity: number; confirmedInterest: number };
  topProducts: { demandId: number; name: string; status: string; requests: number; uniqueCustomers: number; quantity: number }[];
  topCategories: { categoryId: number | null; categoryName: string | null; requests: number }[];
  topBrands: { brandId: number | null; brandName: string | null; requests: number }[];
  byLocation: { locationId: number; locationName: string; requests: number; quantity: number }[];
  timeline: { bucket: string; requests: number; quantity: number }[];
  workflow: { new: number; underReview: number; approvedNotOrdered: number; orderedNotReceived: number; partiallyReceived: number; available: number; rejected: number; dismissed: number };
  conversion: {
    everApproved: number; introduced: number; introducedRate: number;
    requestsBeforeIntroduction: number; interestedCustomers: number; customersWhoPurchased: number; requestToPurchaseRate: number;
    unitsReceived: number; unitsSold: number; revenue: number; cost: number; grossProfit: number; remainingStock: number; sellThroughRate: number;
    perProduct: { demandId: number; productName: string; requests: number; interestedCustomers: number; unitsReceived: number; unitsSold: number; revenue: number; cost: number; grossProfit: number; remainingStock: number; sellThroughRate: number }[];
  };
}
