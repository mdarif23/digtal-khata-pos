import api from "@/api/axios.js";
import type {
  CreateDemandRequestPayload,
  CreateDemandRequestResult,
  DemandListRow,
  DemandMatchSuggestion,
  PageMeta,
} from "../types/demand.types.js";

/**
 * Product Demand Tracker API (Phase 1). Envelope convention matches the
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
