import { useQuery } from "@tanstack/react-query";
import { getActiveBusinessId, getActiveLocationId } from "@/api/axios.js";
import { getInvoicePage, getSalesApi } from "../sales.api.js";

/**
 * Sales list data (Phase 6 Feature 1, domain 3). The LIST lives in TanStack
 * Query; the checkout/refund ACTIONS stay in useSalesStore (they are
 * mutations against the same API and refresh this query on success).
 *
 * Realtime parity note: sale.created never refreshed the sales list before
 * this migration (only the product catalog) — that stays exactly the same.
 */
export const saleKeys = {
  all: ["sales"] as const,
  list: () =>
    ["sales", getActiveBusinessId(), getActiveLocationId(), "list"] as const,
};

export function useSalesQuery() {
  return useQuery({
    queryKey: saleKeys.list(),
    queryFn: getSalesApi,
  });
}

export function useInvoicePage(page: number, search: string, period: string, refund: string) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const until = new Date(start);
  until.setDate(until.getDate() + 1);
  if (period !== "today") start.setDate(start.getDate() - (period === "7-days" ? 6 : 29));
  const params = {
    page, pageSize: 25, search: search.trim(), refund,
    ...(period !== "all" && { from: start.toISOString(), until: until.toISOString() }),
  };
  return useQuery({
    queryKey: [...saleKeys.list(), params],
    queryFn: ({ signal }) => getInvoicePage(params, signal),
    gcTime: 60_000,
  });
}
