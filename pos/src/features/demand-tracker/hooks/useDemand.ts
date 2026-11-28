import { useEffect, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient.js";
import {
  createDemandRequestApi,
  getDemandsApi,
  suggestDemandNamesApi,
  type DemandListFilters,
} from "../api/demand.api.js";
import type { CreateDemandRequestPayload } from "../types/demand.types.js";

/**
 * Demand tracker server-state hooks (Phase 1). Query-key factory follows
 * the warranty/pricing house pattern; mutations invalidate the feature
 * root so the phase-2 dashboard picks up new demands automatically.
 */

export const demandKeys = {
  all: ["demands"] as const,
  list: (filters: DemandListFilters) =>
    [...demandKeys.all, "list", filters] as const,
  suggest: (q: string) => [...demandKeys.all, "suggest", q] as const,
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

/** Minimal tracker list (phase 1 smoke + phase 2 dashboard foundation). */
export function useDemandsQuery(filters: DemandListFilters) {
  return useQuery({
    queryKey: demandKeys.list(filters),
    queryFn: () => getDemandsApi(filters),
    placeholderData: keepPreviousData,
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

/** Feature-local debounce (house pattern: duplicated per feature). */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
