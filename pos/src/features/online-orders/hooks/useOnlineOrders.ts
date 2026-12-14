import {useSessionStore} from "@/auth/sessionStore";
import {
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  addPackageApi,
  bookSteadfastOrderApi,
  assignOrderApi,
  cancelOrderApi,
  confirmOrderApi,
  confirmPickupApi,
  deliverOrderApi,
  deliveryFailedApi,
  getOrderApi,
  getOrderFulfillmentApi,
  getOrderTimelineApi,
  getOrdersSummaryApi,
  getPackagingDefaultsApi,
  handOffCourierOrderApi,
  listAssignableStaffApi,
  listOrdersApi,
  markOrderPaidApi,
  readyToShipApi,
  readyForPickupApi,
  refreshSteadfastOrderApi,
  removePackageApi,
  saveSteadfastCredentialsApi,
  shipOrderApi,
  startProcessingApi,
  unassignOrderApi,
  updatePackageApi,
  updateShipmentApi,
} from "../api/onlineOrders.api";
import type {
  DeliverInput,
  MarkPaidInput,
  OnlineOrdersFilters,
  PackageInput,
  ShipmentInput,
} from "../types/onlineOrders.types";

/** Query-key factory — follows the due-management/procurement convention. */
export const onlineOrderKeys = {
  all: ["online-orders"] as const,
  list: (filters: OnlineOrdersFilters) =>
    [...onlineOrderKeys.all, "list", filters] as const,
  summary: (
    filters: Pick<
      OnlineOrdersFilters,
      "channel" | "storefrontId" | "locationId" | "from" | "to"
    >,
  ) => [...onlineOrderKeys.all, "summary", filters] as const,
  detail: (orderId: number) =>
    [...onlineOrderKeys.all, "detail", orderId] as const,
  timeline: (orderId: number) =>
    [...onlineOrderKeys.all, "timeline", orderId] as const,
  fulfillment: (orderId: number) =>
    [...onlineOrderKeys.all, "fulfillment", orderId] as const,
  packagingDefaults: (orderId: number) =>
    [...onlineOrderKeys.all, "packaging-defaults", orderId] as const,
};

export function useOnlineOrders(filters: OnlineOrdersFilters) {
  return useQuery({
    queryKey: [...onlineOrderKeys.list(filters),useSessionStore(s=>s.businessId)],
    queryFn: () => listOrdersApi(filters),
    // New storefront/Woo orders arrive server-side — poll lightly so the
    // list stays fresh without any manual refresh.
    refetchInterval: 30_000,
  });
}

export function useOrdersSummary(
  filters: Pick<OnlineOrdersFilters, "channel" | "storefrontId" | "locationId" | "from" | "to">,
) {
  return useQuery({
    queryKey: [...onlineOrderKeys.summary(filters),useSessionStore(s=>s.businessId)],
    queryFn: () => getOrdersSummaryApi(filters),
    refetchInterval: 30_000,
  });
}

export function useOnlineOrder(orderId: number, watchCourier = false) {
  return useQuery({
    queryKey: onlineOrderKeys.detail(orderId),
    queryFn: () => getOrderApi(orderId),
    enabled: orderId > 0,
    refetchInterval: watchCourier ? 30_000 : false,
  });
}

export function useOrderTimeline(orderId: number, watchCourier = false) {
  return useQuery({
    queryKey: onlineOrderKeys.timeline(orderId),
    queryFn: () => getOrderTimelineApi(orderId),
    enabled: orderId > 0,
    refetchInterval: watchCourier ? 30_000 : false,
  });
}

export function useOrderFulfillment(orderId: number) {
  return useQuery({
    queryKey: onlineOrderKeys.fulfillment(orderId),
    queryFn: () => getOrderFulfillmentApi(orderId),
    enabled: orderId > 0,
    refetchInterval: (query) => query.state.data?.shipment?.courierBookingState === "booked" ? 30_000 : false,
  });
}

export function usePackagingDefaults(orderId: number, enabled: boolean) {
  return useQuery({
    queryKey: onlineOrderKeys.packagingDefaults(orderId),
    queryFn: () => getPackagingDefaultsApi(orderId),
    enabled: enabled && orderId > 0,
  });
}

function useInvalidateOnlineOrders() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: onlineOrderKeys.all });
  };
}

/** Every mutation invalidates the whole online-orders subtree — the list,
 * summary and any open order detail all refresh together. */
export function useOrderMutation<TInput, TResult = void>(
  mutationFn: (input: TInput) => Promise<TResult>,
) {
  const invalidate = useInvalidateOnlineOrders();
  return useMutation({
    mutationFn,
    onSuccess: invalidate,
  });
}

export function useConfirmOrder() {
  return useOrderMutation((input:number|{orderId:number;serials:Record<string,string[]>}) => typeof input==="number"?confirmOrderApi(input):confirmOrderApi(input.orderId,input.serials));
}

export function useStartProcessing() {
  return useOrderMutation((orderId: number) => startProcessingApi(orderId));
}

export function useCancelOrder() {
  return useOrderMutation(
    ({
      orderId,
      reason,
    }: {
      orderId: number;
      reason?: string | undefined;
    }) => cancelOrderApi(orderId, reason),
  );
}

export function useReadyToShip() {
  return useOrderMutation((orderId: number) => readyToShipApi(orderId));
}

export function useReadyForPickup() {
  return useOrderMutation(readyForPickupApi);
}

export function useConfirmPickup() {
  return useOrderMutation(({ orderId, code,serials }: { orderId: number; code: string;serials?:Record<string,string[]> }) => confirmPickupApi(orderId, code,serials));
}

export function useShipOrder() {
  return useOrderMutation(
    ({ orderId, payload }: { orderId: number; payload: ShipmentInput }) =>
      shipOrderApi(orderId, payload),
  );
}

export function useBookSteadfastOrder() {
  const invalidate = useInvalidateOnlineOrders();
  return useMutation({ mutationFn: bookSteadfastOrderApi, onSettled: invalidate });
}

export function useRefreshSteadfastOrder() {
  return useOrderMutation(refreshSteadfastOrderApi);
}

export function useHandOffCourierOrder() {
  return useOrderMutation(handOffCourierOrderApi);
}

export function useSaveSteadfastCredentials() {
  return useOrderMutation(saveSteadfastCredentialsApi);
}

export function useUpdateShipment() {
  return useOrderMutation(
    ({ orderId, payload }: { orderId: number; payload: ShipmentInput }) =>
      updateShipmentApi(orderId, payload),
  );
}

export function useDeliverOrder() {
  return useOrderMutation(
    ({ orderId, payload }: { orderId: number; payload: DeliverInput }) =>
      deliverOrderApi(orderId, payload),
  );
}

export function useMarkOrderPaid() {
  return useOrderMutation(
    ({ orderId, payload }: { orderId: number; payload: MarkPaidInput }) =>
      markOrderPaidApi(orderId, payload),
  );
}

export function useAddPackage() {
  return useOrderMutation(
    ({ orderId, payload }: { orderId: number; payload: PackageInput }) =>
      addPackageApi(orderId, payload),
  );
}

export function useUpdatePackage() {
  return useOrderMutation(
    ({
      orderId,
      packageId,
      payload,
    }: {
      orderId: number;
      packageId: number;
      payload: PackageInput;
    }) => updatePackageApi(orderId, packageId, payload),
  );
}

export function useRemovePackage() {
  return useOrderMutation(
    ({ orderId, packageId }: { orderId: number; packageId: number }) =>
      removePackageApi(orderId, packageId),
  );
}

// Assignment (Flexible Operating Model Phase 3, migration 0088)

export function useAssignableStaff(enabled: boolean, orderId: number) {
  return useQuery({
    queryKey: [...onlineOrderKeys.all, "assignable-staff", useSessionStore(s => s.businessId), orderId] as const,
    queryFn: () => listAssignableStaffApi(orderId),
    enabled,
    staleTime: 60_000,
  });
}

export function useAssignOrder() {
  return useOrderMutation(
    ({ orderId, userId }: { orderId: number; userId: number }) =>
      assignOrderApi(orderId, userId),
  );
}

export function useUnassignOrder() {
  return useOrderMutation(({ orderId }: { orderId: number }) =>
    unassignOrderApi(orderId),
  );
}

export function useDeliveryFailed() {
  return useOrderMutation(
    ({ orderId, note }: { orderId: number; note?: string | undefined }) =>
      deliveryFailedApi(orderId, note),
  );
}
