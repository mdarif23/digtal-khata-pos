import { useQuery } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import axios from "../../../api/axios.js";
import { useSessionStore } from "../../../auth/sessionStore.js";
import { cacheCatalog, readCatalog, STORE_DELIVERY_ZONES } from "./db.js";

export interface CounterDeliveryZone {
  id: number;
  name: string;
  storefrontName: string;
  areas: string[];
  rate: number;
  freeThreshold: number | null;
}

export async function loadCounterDeliveryZones(
  scope: string | null,
  fetchZones: () => Promise<CounterDeliveryZone[]>,
  online: boolean,
) {
  if (online) {
    try {
      const zones = await fetchZones();
      if (scope) void cacheCatalog(STORE_DELIVERY_ZONES, scope, zones).catch(() => undefined);
      return { zones, fromCache: false };
    } catch (error) {
      if (!isAxiosError(error) || error.response) throw error;
    }
  }
  const zones = scope ? await readCatalog<CounterDeliveryZone>(STORE_DELIVERY_ZONES, scope) : null;
  return { zones: zones ?? [], fromCache: true };
}

export function useCounterDeliveryZones(enabled = true) {
  const businessId = useSessionStore((s) => s.businessId);
  const userId = useSessionStore((s) => s.user?.id);
  const scope = userId && businessId ? `delivery-zones:${userId}:${businessId}` : null;
  return useQuery({
    queryKey: ["pos", "delivery-zones", userId, businessId],
    enabled,
    networkMode: "always",
    refetchOnReconnect: "always",
    queryFn: ({ signal }) => loadCounterDeliveryZones(scope, async () => {
      const { data } = await axios.get<{ data: CounterDeliveryZone[] }>("/sales/delivery-zones", { signal });
      return data.data;
    }, navigator.onLine),
  });
}
