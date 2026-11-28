import api from "@/api/axios.js";
import type {
  CreateDemandRequestPayload,
  CreateDemandRequestResult,
  DemandDashboardStats,
  DemandDetail,
  DemandListRow,
  DemandMatchSuggestion,
  DemandSettings,
  NotifyCustomersResult,
  DemandAnalyticsResult,
  PageMeta,
} from "../types/demand.types.js";

/**
 * Product Demand Tracker API. Envelope convention matches the
 * warranty/pricing features: `{ success, data, meta? }`.
 */

export async function createDemandRequestApi(
  payload: CreateDemandRequestPayload,
): Promise<CreateDemandRequestResult> {
  const res = await api.post(
    "/product-demands/requests",
    payload,
  );
  return res.data.data as CreateDemandRequestResult;
}

export async function suggestDemandNamesApi(
  q: string,
  limit = 5,
): Promise<DemandMatchSuggestion[]> {
  const res = await api.get("/product-demands/suggest", {
    params: { q, limit },
  });
  return res.data.data as DemandMatchSuggestion[];
}

export interface DemandListFilters {
  search?: string;
  status?: string;
  categoryId?: number;
  brandId?: number;
  level?: string;
  availability?: string;
  dateFrom?: string;
  dateTo?: string;
  sortBy?: "last_requested" | "request_count" | "quantity";
  page?: number;
  pageSize?: number;
}

/** Strips null/undefined/"" params — the shared toParams house pattern. */
function toParams(filters: DemandListFilters): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(filters).filter(
      ([, value]) => value !== null && value !== undefined && value !== "",
    ),
  );
}

export async function getDemandsApi(
  filters: DemandListFilters,
): Promise<{ data: DemandListRow[]; meta: PageMeta }> {
  const res = await api.get("/product-demands", { params: toParams(filters) });
  return { data: res.data.data as DemandListRow[], meta: res.data.meta as PageMeta };
}

export async function getDemandDashboardApi(): Promise<DemandDashboardStats> {
  const res = await api.get("/product-demands/dashboard");
  return res.data.data as DemandDashboardStats;
}

export async function getDemandDetailApi(id: number): Promise<DemandDetail> {
  const res = await api.get(`/product-demands/${id}`);
  return res.data.data as DemandDetail;
}

export async function patchDemandStatusApi(
  id: number,
  status: string,
  reason?: string,
): Promise<void> {
  await api.patch(`/product-demands/${id}/status`, { status, reason });
}

export async function mergeDemandApi(
  id: number,
  targetDemandId: number,
  reason?: string,
): Promise<{ targetId: number }> {
  const res = await api.post(`/product-demands/${id}/merge`, {
    targetDemandId,
    reason,
  });
  return res.data.data as { targetId: number };
}

export async function getDemandSettingsApi(): Promise<DemandSettings> {
  const res = await api.get("/product-demands/settings");
  return res.data.data as DemandSettings;
}

export async function patchDemandSettingsApi(
  patch: Omit<DemandSettings, "businessId">,
): Promise<DemandSettings> {
  const res = await api.patch("/product-demands/settings", patch);
  return res.data.data as DemandSettings;
}

// ---------------------------------------------------------------------------
// Phase 3 — catalog + purchase bridge
// ---------------------------------------------------------------------------

export async function linkDemandProductApi(
  id: number,
  productId: number,
  variantId?: number,
): Promise<{ productId: number; variantId: number | null }> {
  const res = await api.post(`/product-demands/${id}/link-product`, {
    productId,
    variantId,
  });
  return res.data.data;
}

export interface CreateDemandProductPayload {
  unitId: number;
  sellingPrice?: number;
  name?: string;
  categoryId?: number | null;
  brandId?: number | null;
}

export async function createDemandProductApi(
  id: number,
  payload: CreateDemandProductPayload,
): Promise<{ productId: number; variantId: number | null }> {
  const res = await api.post(`/product-demands/${id}/create-product`, payload);
  return res.data.data;
}

export interface CreateDemandPurchaseOrderPayload {
  variantId: number;
  supplierId?: number | null;
  quantity: number;
  purchasePrice: number;
  notes?: string;
}

export async function createDemandPurchaseOrderApi(
  id: number,
  payload: CreateDemandPurchaseOrderPayload,
): Promise<{ purchaseId: number; purchaseOrderNumber: string }> {
  const res = await api.post(
    `/product-demands/${id}/create-purchase-order`,
    payload,
  );
  return res.data.data;
}

// ---------------------------------------------------------------------------
// Phase 4 — interest updates + "product arrived" notifications
// ---------------------------------------------------------------------------

export async function patchDemandRequestApi(
  id: number,
  requestId: number,
  patch: { interestStatus: string; contactPhone?: string; contactEmail?: string },
): Promise<void> {
  await api.patch(`/product-demands/${id}/requests/${requestId}`, patch);
}

export async function notifyDemandCustomersApi(
  id: number,
  channel: "sms" | "whatsapp" | "email",
): Promise<NotifyCustomersResult> {
  const res = await api.post(`/product-demands/${id}/notify-customers`, {
    channel,
  });
  return res.data.data as NotifyCustomersResult;
}

export async function getDemandAnalyticsApi(params: {
  dateFrom?: string;
  dateTo?: string;
  locationId?: number;
  granularity?: "week" | "month";
}): Promise<DemandAnalyticsResult> {
  const res = await api.get("/product-demands/analytics", { params: toParams(params) });
  return res.data.data as DemandAnalyticsResult;
}
