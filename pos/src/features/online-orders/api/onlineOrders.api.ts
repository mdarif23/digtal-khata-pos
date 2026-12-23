import api, { API_BASE_URL } from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import type { SaleRefundRequest } from "@/features/pos/public/refund-request";
import type {
  DeliverInput,
  MarkPaidInput,
  OnlineOrdersFilters,
  OnlineOrdersList,
  OrdersSummary,
  OrderDetail,
  OrderFulfillmentSnapshot,
  OrderTimelineEvent,
  PackageInput,
  PackagingDefaults,
  ShipmentInput,
} from "../types/onlineOrders.types";

/** Online Order Management API (module one/two). Every endpoint is
 * business-scoped via the path; the auth/location headers are attached by
 * the axios interceptors. */

export type ApiEnvelope<T> = { success: boolean; message?: string; data: T };
type OrdersListEnvelope = { success: boolean; message?: string } & OnlineOrdersList;

function requireBusinessId(): number {
  const businessId = useSessionStore.getState().businessId;
  if (!businessId) {
    throw new Error("No active business — please select a business first.");
  }
  return businessId;
}

export async function getOrderFulfillmentLocations(orderId: number) {
  const { data } = await api.get<ApiEnvelope<{ currentLocationId: number; locations: { id: number; name: string }[] }>>(
    `/businesses/${requireBusinessId()}/orders/${orderId}/fulfillment-location`);
  return data.data;
}

export async function moveOrderFulfillmentLocation(orderId: number, locationId: number, expectedSourceId: number) {
  await api.patch(`/businesses/${requireBusinessId()}/orders/${orderId}/fulfillment-location`, { locationId, expectedSourceId });
}

function toQuery(filters: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export async function listOrdersApi(
  filters: OnlineOrdersFilters,
): Promise<OnlineOrdersList> {
  const businessId = requireBusinessId();
  const { data } = await api.get<OrdersListEnvelope>(
    `/businesses/${businessId}/orders${toQuery({ ...filters })}`,
  );
  return {
    orders: data.orders,
    total: data.total,
    page: data.page,
    pageSize: data.pageSize,
  };
}

export async function getOrdersSummaryApi(
  filters: Pick<OnlineOrdersFilters, "channel" | "storefrontId" | "locationId" | "from" | "to">,
): Promise<OrdersSummary> {
  const businessId = requireBusinessId();
  const { data } = await api.get<ApiEnvelope<OrdersSummary>>(
    `/businesses/${businessId}/orders/summary${toQuery({ ...filters })}`,
  );
  return data.data;
}

export async function getOrderApi(orderId: number): Promise<OrderDetail> {
  const businessId = requireBusinessId();
  const { data } = await api.get<ApiEnvelope<OrderDetail>>(
    `/businesses/${businessId}/orders/${orderId}`,
  );
  return data.data;
}

export async function recordSteadfastReturnApi({ orderId, requestKey, options }: {
  orderId: number;
  requestKey: string;
  options: SaleRefundRequest;
}) {
  const { data } = await api.post<ApiEnvelope<{
    refundTotal: number;
    receivableReduction: number;
    payoutAmount: number;
    replayed?: boolean;
    providerRefundId?: string | null;
    providerPayout: { paid: boolean; reason?: string } | null;
  }>>(`/businesses/${requireBusinessId()}/orders/${orderId}/couriers/steadfast/return`, { ...options, requestKey });
  return data.data;
}

export async function getOrderTimelineApi(
  orderId: number,
): Promise<OrderTimelineEvent[]> {
  const businessId = requireBusinessId();
  const { data } = await api.get<ApiEnvelope<OrderTimelineEvent[]>>(
    `/businesses/${businessId}/orders/${orderId}/timeline`,
  );
  return data.data;
}

export async function getOrderFulfillmentApi(
  orderId: number,
): Promise<OrderFulfillmentSnapshot> {
  const businessId = requireBusinessId();
  const { data } = await api.get<ApiEnvelope<OrderFulfillmentSnapshot>>(
    `/businesses/${businessId}/orders/${orderId}/fulfillment`,
  );
  return data.data;
}

export async function getPackagingDefaultsApi(
  orderId: number,
): Promise<PackagingDefaults> {
  const businessId = requireBusinessId();
  const { data } = await api.get<ApiEnvelope<PackagingDefaults>>(
    `/businesses/${businessId}/orders/${orderId}/packaging-defaults`,
  );
  return data.data;
}

async function postAction(
  orderId: number,
  action: string,
  body?: unknown,
): Promise<void> {
  const businessId = requireBusinessId();
  await api.post(
    `/businesses/${businessId}/orders/${orderId}/${action}`,
    body ?? {},
  );
}

export async function confirmOrderApi(orderId: number,serials?:Record<string,string[]>): Promise<void> {
  await postAction(orderId, "confirm",{serials});
}

export async function startProcessingApi(orderId: number): Promise<void> {
  await postAction(orderId, "start-processing");
}

export async function cancelOrderApi(
  orderId: number,
  reason?: string | undefined,
): Promise<void> {
  await postAction(orderId, "cancel", { reason: reason ?? null });
}

export async function readyToShipApi(orderId: number): Promise<void> {
  await postAction(orderId, "ready-to-ship");
}

export async function readyForPickupApi(orderId: number): Promise<void> {
  await postAction(orderId, "ready-for-pickup");
}

export async function confirmPickupApi(orderId: number, code: string,serials?:Record<string,string[]>): Promise<void> {
  await postAction(orderId, "confirm-pickup", { code, cashReceived: true,serials });
}

export async function markOrderPaidApi(
  orderId: number,
  payload: MarkPaidInput,
): Promise<void> {
  await postAction(orderId, "mark-paid", payload);
}

export async function deliverOrderApi(
  orderId: number,
  payload: DeliverInput,
): Promise<void> {
  await postAction(orderId, "deliver", payload);
}

export async function shipOrderApi(
  orderId: number,
  payload: ShipmentInput,
): Promise<void> {
  await postAction(orderId, "ship", payload);
}

export async function saveSteadfastCredentialsApi(credentials: { apiKey: string; secretKey: string }) {
  await api.put(`/businesses/${requireBusinessId()}/orders/couriers/steadfast`, credentials);
}

export async function rotateSteadfastWebhookTokenApi() {
  const { data } = await api.post<ApiEnvelope<{ token: string; callbackPath: string }>>(
    `/businesses/${requireBusinessId()}/orders/couriers/steadfast/webhook-token`,
  );
  const callbackUrl = new URL(data.data.callbackPath, new URL(API_BASE_URL, window.location.href));
  return { token: data.data.token, callbackUrl: callbackUrl.href };
}

export async function bookSteadfastOrderApi(orderId: number) {
  await postAction(orderId, "couriers/steadfast/book");
}

export async function refreshSteadfastOrderApi(orderId: number) {
  await postAction(orderId, "couriers/steadfast/refresh");
}

export async function handOffCourierOrderApi(orderId: number) {
  await postAction(orderId, "ship", { bookedCourier: true });
}

export async function updateShipmentApi(
  orderId: number,
  payload: ShipmentInput,
): Promise<void> {
  const businessId = requireBusinessId();
  await api.patch(
    `/businesses/${businessId}/orders/${orderId}/shipment`,
    payload,
  );
}

export async function addPackageApi(
  orderId: number,
  payload: PackageInput,
): Promise<void> {
  await postAction(orderId, "packages", payload);
}

export async function updatePackageApi(
  orderId: number,
  packageId: number,
  payload: PackageInput,
): Promise<void> {
  const businessId = requireBusinessId();
  await api.patch(
    `/businesses/${businessId}/orders/${orderId}/packages/${packageId}`,
    payload,
  );
}

export async function removePackageApi(
  orderId: number,
  packageId: number,
): Promise<void> {
  const businessId = requireBusinessId();
  await api.delete(
    `/businesses/${businessId}/orders/${orderId}/packages/${packageId}`,
  );
}

// ---------------------------------------------------------------------------
// Assignment (Flexible Operating Model Phase 3, migration 0088)
// ---------------------------------------------------------------------------

export interface AssignableStaffMember {
  id: number;
  fullName: string;
  email: string;
}

export async function listAssignableStaffApi(orderId: number): Promise<
  AssignableStaffMember[]
> {
  const businessId = requireBusinessId();
  const { data } = await api.get<ApiEnvelope<AssignableStaffMember[]>>(
    `/businesses/${businessId}/orders/assignable-staff`, { params: { orderId } },
  );
  return data.data;
}

export async function assignOrderApi(
  orderId: number,
  userId: number,
): Promise<void> {
  await postAction(orderId, "assign", { userId });
}

export async function unassignOrderApi(orderId: number): Promise<void> {
  const businessId = requireBusinessId();
  await api.delete(`/businesses/${businessId}/orders/${orderId}/assign`);
}

export async function deliveryFailedApi(
  orderId: number,
  note?: string | undefined,
): Promise<void> {
  await postAction(orderId, "delivery-failed", { note: note ?? null });
}

export function recordParcel(orderId:number,body:unknown){return postAction(orderId,"parcel",body)}
export type StatementRow=Record<string,string|number|null>;
export type Review={outcomes:StatementRow[];parcels:StatementRow[];totals:StatementRow[]};
export async function reviewStatements(rows?:unknown):Promise<Review>{
 const url="/businesses/"+requireBusinessId()+"/orders/statement-review";
 const response=rows===undefined?await api.get<ApiEnvelope<Review>>(url):await api.post<ApiEnvelope<Review>>(url,{rows});
 return response.data.data;
}

export async function serviceHistory(id:number){
 return (await api.get<ApiEnvelope<StatementRow[]>>("/businesses/"+requireBusinessId()+"/orders/"+id+"/service-updates")).data.data;
}
