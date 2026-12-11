import api from "../../api/axios.js";
import { buildVariantName } from "@/lib/variantDisplay";

export type TransferStatus =
  | "draft"
  | "shipped"
  | "partially_received"
  | "received"
  | "cancelled";

export interface TransferItem {
  id: number;
  variantId: number;
  sku: string | null;
  barcode: string | null;
  productName: string | null;
  variantOptions?: string | null | undefined;
  variantName?: string | null | undefined;
  quantity: number;
  quantityShipped: number;
  quantityReceived: number;
  quantityReserved: number;
  soldByWeight: boolean;
  requestedUnits: { quantity: number; unit: string; factor: number }[] | null;
  unitCost?: number;
  serialNumbers?: string[] | null;
}

export interface TransferDiscrepancyRow {
  id: number;
  itemId: number;
  shippedQty: number;
  receivedQty: number;
  difference: number;
  reason: string | null;
  createdAt: string;
}

export interface TransferPickInput {
  items: { itemId: number; quantity: number; batchId?: number; serials?: string[] }[];
  packages?: number;
  packageReference?: string;
  shipmentWeight?: number;
  notes?: string;
}

export type TransferPickManifest = Omit<TransferPickInput, "items"> & {
  id: string; pickedBy: number; pickedAt: string;
  items: (TransferPickInput["items"][number] & { batches?: { id: number; number: string | null;
    quantity: number; expiresOn: string | null; serials: string[] }[] })[];
};

export interface TransferDetail {
  id: number;
  transferNumber: string;
  businessName: string;
  timezone: string;
  createdByUserId: number | null;
  fromLocationId: number;
  fromLocationName: string;
  toLocationId: number;
  toLocationName: string;
  status: TransferStatus;
  notes: string | null;
  shippedAt: string | null;
  receivedAt: string | null;
  readyToShip: boolean;
  pendingPick: TransferPickManifest | null;
  reversalOfTransferId: number | null;
  shipments: { id: number; shippedAt: string; shippedBy: number | null; expectedDate: string | null; pickManifest: TransferPickManifest | null; lines: {
    itemId: number; quantity: number; outstanding: number; serialNumbers: string[];
    batches: { number: string | null; quantity: number; expiresOn: string | null; serials: string[] }[];
  }[] }[];
  exceptions: { id: number; itemId: number; shipmentId: number | null; kind: string; quantity: number;
    reason: string; resolvedAt: string | null; resolution: string | null; resolutionKind: string | null }[];
  authorizedBy: number | null;
  authorizedAt: string | null;
  reservationExpiresAt: string | null;
  createdAt: string | null;
  items: TransferItem[];
  /** Phase 4: recorded receive-time shortfalls. */
  discrepancies?: TransferDiscrepancyRow[];
  receipts?: { id: number; receivedAt: string; receivedBy: number; lines: {
    itemId: number; shipmentId?: number; received: number; damaged: number; missing: number; returned: number;
    quarantined?: number; receivedSerials?: string[]; dispositionSerials?: string[]; reason: string | null;
  }[] }[];
}

export interface TransferListItem {
  id: number;
  transferNumber: string;
  fromLocationId: number;
  fromLocationName: string;
  toLocationId: number;
  toLocationName: string;
  status: TransferStatus;
  itemCount: number;
  totalQuantity: number;
  inTransit: number;
  delayedShipments: number;
  unresolvedExceptions: number;
  createdAt: string | null;
  shippedAt: string | null;
  receivedAt: string | null;
}

export interface TransferLane {
  sourceId: number; destinationId: number; enabled: boolean; autoDraft: boolean; leadDays: number;
  autoReserve: boolean; reservationHours: number | null;
  fixedCost: number; variableCost: number; minimumQuantity: number; maximumQuantity: number | null;
}

export interface TransferPerformanceRow {
  sourceId: number | null; destinationId: number | null; source: string | null; destination: string | null;
  total: number; completed: number; cancelled: number; shipped: number; received: number; dispatched: number;
  partialReceipts: number; receivingTransfers: number; discrepant: number; lost: number; returned: number; onTime: number; datedDeliveries: number;
  scheduled: number; scheduledCompleted: number;
  approvalHours: number | null; pickHours: number | null; dispatchHours: number | null;
  transportHours: number | null; receivingHours: number | null;
  costedTransfers: number; costedUnits: number; booked: string | null; paid: string | null;
  shippedValue: string | null; lostValue: string | null;
}

export async function getTransferPerformanceApi(from: string, to: string) {
  const { data } = await api.get<{ data: { timezone: string; currency: string; summary: TransferPerformanceRow; routes: TransferPerformanceRow[];
    canViewCosts: boolean; canViewExpenses: boolean } }>("/stock-transfers/performance", { params: { from, to } });
  return data.data;
}

export async function getTransferLanesApi() {
  const { data } = await api.get<{ data: TransferLane[] }>("/stock-transfers/lanes");
  return data.data;
}

export async function saveTransferLaneApi(lane: TransferLane) {
  await api.put("/stock-transfers/lanes", lane);
}

interface TransferExpenseRecord { id: number; title: string; amount: number; expenseDate: string; locationId: number; paidAmount: number }
export interface TransferExpenses {
  linked: TransferExpenseRecord[]; candidates: TransferExpenseRecord[]; totals: { booked: number; paid: number };
}

export async function getTransferExpensesApi(transferId: number) {
  const { data } = await api.get<{ data: TransferExpenses }>(`/stock-transfers/${transferId}/expenses`);
  return data.data;
}

export async function linkTransferExpenseApi(transferId: number, expenseId: number) {
  const { data } = await api.post<{ data: TransferExpenses }>(`/stock-transfers/${transferId}/expenses`, { expenseId });
  return data.data;
}

export async function getTransfersApi(): Promise<TransferListItem[]> {
  const res = await api.get<{ success: boolean; data: TransferListItem[] }>(
    "/stock-transfers",
  );
  return res.data.data;
}

export async function getTransferApi(id: number): Promise<TransferDetail> {
  const res = await api.get<{ success: boolean; data: TransferDetail }>(
    `/stock-transfers/${id}`,
  );
  return res.data.data;
}

export async function createTransferApi(input: {
  requestId?: string;
  fromLocationId: number;
  toLocationId: number;
  warehouseRequest?: boolean;
  notes?: string | undefined;
  items: { variantId: number; quantity: number; uomConversionId?: number }[];
}): Promise<TransferDetail> {
  const res = await api.post<{ success: boolean; data: TransferDetail }>(
    "/stock-transfers",
    input,
  );
  return res.data.data;
}

export async function getReplenishmentWarehouses(destinationId: number, signal: AbortSignal) {
  const { data } = await api.get<{ data: { id: number; name: string }[] }>("/stock-transfers/replenishment-warehouses", {
    params: { destinationId }, signal,
  });
  return data.data;
}

export async function authorizeTransferApi(id: number, items: { itemId: number; quantity: number }[]): Promise<TransferDetail> {
  const res = await api.post<{ success: boolean; data: TransferDetail }>(
    `/stock-transfers/${id}/authorize`,
    { items },
  );
  return res.data.data;
}

export async function shipTransferApi(id: number, shipment: {
  requestId: string; pickId?: string; expectedDate?: string; items: { itemId: number; quantity: number }[];
}): Promise<TransferDetail> {
  const res = await api.post<{ success: boolean; data: TransferDetail }>(
    `/stock-transfers/${id}/ship`,
    shipment,
  );
  return res.data.data;
}

export async function recordTransferPickApi(id: number, pick: TransferPickInput): Promise<TransferDetail> {
  const { data } = await api.post<{ data: TransferDetail }>(`/stock-transfers/${id}/pick`, pick);
  return data.data;
}

export async function createTransferReversalApi(id: number, input: { requestId: string; reason: string;
  items: { itemId: number; quantity: number }[] }) {
  const { data } = await api.post<{ data: TransferDetail }>(`/stock-transfers/${id}/reverse`, input);
  return data.data;
}

export async function receiveTransferApi(
  id: number,
  items?: { itemId: number; quantity: number; expectedReceived?: number; damaged?: number; returned?: number;
    dispositionSerials?: string[]; receivedSerials?: string[] }[],
  opts?: {
    reasons?: Record<string, string>;
    forceComplete?: boolean;
    requestId?: string;
    shipmentId?: number;
  },
): Promise<TransferDetail> {
  const res = await api.post<{ success: boolean; data: TransferDetail }>(
    `/stock-transfers/${id}/receive`,
    {
      ...(items === undefined ? {} : { items }),
      ...(opts?.reasons ? { reasons: opts.reasons } : {}),
      ...(opts?.forceComplete ? { forceComplete: true } : {}),
      ...(opts?.requestId ? { requestId: opts.requestId } : {}),
      ...(opts?.shipmentId ? { shipmentId: opts.shipmentId } : {}),
    },
  );
  return res.data.data;
}

export async function writeOffTransferExceptionApi(id: number, exceptionId: number, reason: string): Promise<TransferDetail> {
  const res = await api.post<{ success: boolean; data: TransferDetail }>(
    `/stock-transfers/${id}/exceptions/${exceptionId}/write-off`, { reason },
  );
  return res.data.data;
}

export async function recoverTransferExceptionApi(id: number, exceptionId: number, target: "source" | "destination", reason: string) {
  const { data } = await api.post<{ data: TransferDetail }>(`/stock-transfers/${id}/exceptions/${exceptionId}/recover`, { target, reason });
  return data.data;
}

export async function cancelTransferApi(id: number): Promise<TransferDetail> {
  const res = await api.post<{ success: boolean; data: TransferDetail }>(
    `/stock-transfers/${id}/cancel`,
  );
  return res.data.data;
}

/** Product variants for the item picker (catalog is business-wide). */
export interface VariantOption {
  variantId: number;
  label: string;
  sku: string | null;
}

export async function getVariantOptionsApi(): Promise<VariantOption[]> {
  const res = await api.get<
    {
      id: number;
      name: string;
      variants: {
        id: number;
        sku: string | null;
        options?: { typeName: string; value: string }[] | null;
      }[];
    }[]
  >("/products");
  const options: VariantOption[] = [];
  for (const product of res.data) {
    for (const variant of product.variants ?? []) {
      options.push({
        variantId: variant.id,
        label: buildVariantName(product.name, variant.options),
        sku: variant.sku,
      });
    }
  }
  return options;
}
