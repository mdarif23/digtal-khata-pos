import { useEffect, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient.js";
import {
  createDemandProductApi,
  createDemandPurchaseOrderApi,
  createDemandRequestApi,
  getDemandDashboardApi,
  getDemandDetailApi,
  getDemandSettingsApi,
  getDemandAnalyticsApi,
  getDemandsApi,
  linkDemandProductApi,
  mergeDemandApi,
  notifyDemandCustomersApi,
  patchDemandRequestApi,
  patchDemandSettingsApi,
  patchDemandStatusApi,
  suggestDemandNamesApi,
  type CreateDemandProductPayload,
  type CreateDemandPurchaseOrderPayload,
  type DemandListFilters,
} from "../api/demand.api.js";
import type {
  CreateDemandRequestPayload,
  DemandSettings,
} from "../types/demand.types.js";

/**
 * Demand tracker server-state hooks. Query-key factory follows the
 * warranty/pricing house pattern; mutations invalidate the feature root
 * so the dashboard picks up new demands automatically.
 */

export const demandKeys = {
  all: ["demands"] as const,
  dashboard: () => [...demandKeys.all, "dashboard"] as const,
  list: (filters: DemandListFilters) =>
    [...demandKeys.all, "list", filters] as const,
  detail: (id: number) => [...demandKeys.all, "detail", id] as const,
  suggest: (q: string) => [...demandKeys.all, "suggest", q] as const,
  settings: () => [...demandKeys.all, "settings"] as const,
};

/** Previously requested names for the POS quick-request autocomplete. */
export function useDemandSuggestions(q: string, enabled: boolean) {
  return useQuery({
    queryKey: demandKeys.suggest(q),
    queryFn: () => suggestDemandNamesApi(q),
    enabled: enabled && q.trim().length >= 2,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/** Tracker list — server-side filters + pagination. */
export function useDemandsQuery(filters: DemandListFilters) {
  return useQuery({
    queryKey: demandKeys.list(filters),
    queryFn: () => getDemandsApi(filters),
    placeholderData: keepPreviousData,
  });
}

/** Stat cards above the table. */
export function useDemandDashboard() {
  return useQuery({
    queryKey: demandKeys.dashboard(),
    queryFn: getDemandDashboardApi,
  });
}

/** Detail payload for the drawer (requests timeline, history, stock). */
export function useDemandDetail(id: number, enabled: boolean) {
  return useQuery({
    queryKey: demandKeys.detail(id),
    queryFn: () => getDemandDetailApi(id),
    enabled: enabled && id > 0,
  });
}

export function useDemandSettings() {
  return useQuery({
    queryKey: demandKeys.settings(),
    queryFn: getDemandSettingsApi,
    staleTime: 60_000,
  });
}

export function useCreateDemandRequest() {
  return useMutation({
    mutationFn: (payload: CreateDemandRequestPayload) =>
      createDemandRequestApi(payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

export function usePatchDemandStatus() {
  return useMutation({
    mutationFn: ({ id, status, reason }: { id: number; status: string; reason?: string }) =>
      patchDemandStatusApi(id, status, reason),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

export function useMergeDemands() {
  return useMutation({
    mutationFn: ({ id, targetDemandId, reason }: { id: number; targetDemandId: number; reason?: string }) =>
      mergeDemandApi(id, targetDemandId, reason),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

export function useUpdateDemandSettings() {
  return useMutation({
    mutationFn: (
      patch: Omit<DemandSettings, "businessId">,
    ) => patchDemandSettingsApi(patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

// ---------------------------------------------------------------------------
// Phase 3 — catalog + purchase bridge
// ---------------------------------------------------------------------------

export function useLinkDemandProduct() {
  return useMutation({
    mutationFn: ({ id, productId, variantId }: { id: number; productId: number; variantId?: number }) =>
      linkDemandProductApi(id, productId, variantId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

export function useCreateDemandProduct() {
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: number;
      payload: CreateDemandProductPayload;
    }) => createDemandProductApi(id, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

export function useCreateDemandPurchaseOrder() {
  return useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: number;
      payload: CreateDemandPurchaseOrderPayload;
    }) => createDemandPurchaseOrderApi(id, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

// ---------------------------------------------------------------------------
// Phase 4 — interest updates + customer notifications
// ---------------------------------------------------------------------------

export function usePatchDemandRequest() {
  return useMutation({
    mutationFn: ({
      demandId,
      requestId,
      interestStatus,
    }: {
      demandId: number;
      requestId: number;
      interestStatus: string;
    }) => patchDemandRequestApi(demandId, requestId, { interestStatus }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

export function useNotifyDemandCustomers() {
  return useMutation({
    mutationFn: ({
      id,
      channel,
    }: {
      id: number;
      channel: "sms" | "whatsapp" | "email";
    }) => notifyDemandCustomersApi(id, channel),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: demandKeys.all });
    },
  });
}

/** Feature-local debounce (house pattern: duplicated per feature). */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function useDemandAnalytics(params: {
  dateFrom?: string;
  dateTo?: string;
  locationId?: number;
  granularity?: "week" | "month";
}) {
  return useQuery({
    queryKey: [...demandKeys.all, "analytics", params] as const,
    queryFn: () => getDemandAnalyticsApi(params),
    placeholderData: keepPreviousData,
  });
}
