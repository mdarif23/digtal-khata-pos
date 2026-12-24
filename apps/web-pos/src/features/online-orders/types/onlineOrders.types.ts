/** Online Order Management — shared types (module one/two).
 * Mirrors the backend commerce module contracts. */

export type SalesChannel = "pos" | "offline" | "woocommerce" | "custom_storefront";
export type FulfillmentChannelFilter = "woocommerce" | "custom_storefront" | "counter_delivery";
export type OrderStatus =
  | "pending"
  | "completed"
  | "held"
  | "cancelled"
  | "refunded";
export type PaymentStatus = "paid" | "partial" | "unpaid";
export type FulfillmentState =
  | "unfulfilled"
  | "confirmed"
  | "processing"
  | "packed"
  | "ready_to_ship"
  | "shipped"
  | "delivered"
  | "return_requested"
  | "partially_returned"
  | "returned"
  | "ready_for_pickup"
  | "picked_up";

export const CHANNEL_LABELS: Record<SalesChannel, string> = {
  pos: "Counter delivery",
  offline: "Counter delivery",
  woocommerce: "WooCommerce",
  custom_storefront: "Storefront",
};

export const FULFILLMENT_LABELS: Record<FulfillmentState, string> = {
  unfulfilled: "Unfulfilled",
  confirmed: "Confirmed",
  processing: "Processing",
  packed: "Packed",
  ready_to_ship: "Ready to Ship",
  shipped: "Shipped",
  delivered: "Delivered",
  return_requested: "Return Requested",
  partially_returned: "Partially Returned",
  returned: "Returned",
  ready_for_pickup: "Ready for pickup",
  picked_up: "Picked up",
};

export const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  paid: "Paid",
  partial: "Partial",
  unpaid: "Unpaid",
};

export interface OnlineOrderRow {
  id: number;
  invoiceNumber: string;
  codConfirmBy?:string|null; gatewayExpiresAt?:string|null;
  originStorefrontId?: number | null;
  channel: SalesChannel;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentState;
  finalTotal: number | null;
  externalOrderNumber: string | null;
  customerName: string | null;
  locationName: string | null;
  pickupExpiresAt?: string | null;
  createdAt: string | null;
  itemsCount: number;
  /** Current fulfillment owner (null = unassigned). */
  assignedToUserId: number | null;
  assignedToName: string | null;
}

export const orderQueues={open:"Open orders",confirmation:"Pending confirmation",dispatch:"To dispatch",pickup:"Store pickup",failed:"Failed payments",returns:"Returns",cod:"Outstanding COD"} as const;
export interface OnlineOrdersFilters {
  queue?:keyof typeof orderQueues|undefined;
  storefrontId?: number | "unattributed" | undefined;
  channel?: FulfillmentChannelFilter | undefined;
  status?: OrderStatus | undefined;
  fulfillmentStatus?: FulfillmentState | undefined;
  search?: string | undefined;
  locationId?: number | undefined;
  /** Assignment filter: "me" resolves server-side to the signed-in user. */
  assignee?: "me" | "unassigned" | number | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

export interface OnlineOrdersList {
  orders: OnlineOrderRow[];
  total: number;
  page: number;
  pageSize: number;
}

export interface OrdersSummary {
  total: number;
  newOrders: number;
  confirmed: number;
  processing: number;
  packed: number;
  readyToShip: number;
  readyForPickup?: number;
  pickedUp?: number;
  shipped: number;
  delivered: number;
  cancelled: number;
  returnRequests: number;
  completed: number;
  grossSales: number;
  refundedTotal: number;
  netSales: number;
  unpaidCount: number;
  /** Open (completed, not delivered/returned) orders with no assignee. */
  unassignedCount: number;
}

export interface OrderDetailItem {
  id: number;
  variantId: number;
  sku: string;
  productName: string;
  variantOptions?: string | undefined;
  variantName?: string | undefined;
  quantity: number;
  returnedQuantity?: number;
  assignedSerials?:string[];
  trackingType?: string | null;
  sellingPrice: number;
  lineTotal: number;
}

export interface OrderDetail {
  id: number;
  invoiceNumber: string;
  codConfirmBy?:string|null; gatewayExpiresAt?:string|null;
  originStorefrontId?: number | null;
  channel: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  subtotal: number | null;
  discount: number | null;
  vat: number | null;
  finalTotal: number | null;
  dueAmount: number | null;
  refundDeliveryOnFullReturn?: boolean;
  deliveryFee: number | null;
  note: string | null;
  externalOrderId: string | null;
  externalOrderNumber: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerEmail: string | null;
  locationName: string | null;
  pickupExpiresAt: string | null;
  /** Current fulfillment owner (null = unassigned). */
  assignedToUserId: number | null;
  assignedToName: string | null;
  assignedAt: string | null;
  shippingName: string | null;
  shippingPhone: string | null;
  shippingAddress: string | null;
  shippingCity: string | null;
  shippingArea: string | null;
  deliveryInstructions: string | null;
  createdAt: string | null;
  items: OrderDetailItem[];
}

export interface OrderTimelineEvent {
  id: number;
  eventType: string;
  previousStatus: string | null;
  newStatus: string | null;
  actorType: string;
  actorUserId: number | null;
  actorLabel: string | null;
  note: string | null;
  metadata: unknown;
  createdAt: string | null;
}

export interface OrderPackage {
  id: number;
  saleId: number;
  packageNo: number;
  packageType: string | null;
  weightKg: string | number | null;
  lengthCm: string | number | null;
  widthCm: string | number | null;
  heightCm: string | number | null;
  materialsNote: string | null;
  packingCost: string | number | null;
  packedByUserId: number | null;
  packedAt: string | null;
  notes: string | null;
  createdAt: string | null;
}

export interface OrderShipment {
  id: number;
  saleId: number;
  courierName: string | null;
  courierService: string | null;
  trackingNumber: string | null;
  shipmentDate: string | null;
  expectedDeliveryDate: string | null;
  shippingCost: string | number | null;
  returnShippingCost?: number;
  status: string;
  notes: string | null;
  referenceUrl: string | null;
  courierProvider?: "steadfast" | null;
  courierBookingState?: "booking" | "review" | "booked" | "rejected" | null;
  courierInvoice?: string | null;
  courierConsignmentId?: string | null;
  courierStatus?: string | null;
  courierReturnStatus?: string | null;
  courierTrackingMessage?: string | null;
  courierCheckedAt?: string | null;
  courierCodAmount?: number | null;
}

export interface OrderFulfillmentItem {
  saleItemId: number;
  variantId: number;
  productName: string;
  variantOptions?: string | undefined;
  variantName?: string | undefined;
  sku: string | null;
  quantity: number;
  stockAtLocation: number | null;
}

export interface OrderFulfillmentSnapshot {
  fulfillmentStatus: string;
  packages: OrderPackage[];
  shipment: OrderShipment | null;
  steadfastConfigured?: boolean;
  steadfastWebhookConfigured?: boolean;
  items: OrderFulfillmentItem[];
}

export interface PackagingDefaults {
  totalWeightKg: number;
  isFragile: boolean;
  packagingInstructions: string[];
  handlingInstructions: string[];
}

export interface PackageInput {
  packageType?: string | undefined;
  weightKg?: number | undefined;
  lengthCm?: number | undefined;
  widthCm?: number | undefined;
  heightCm?: number | undefined;
  materialsNote?: string | undefined;
  packingCost?: number | undefined;
  notes?: string | undefined;
}

export interface ShipmentInput {
  courierName?: string | undefined;
  courierService?: string | undefined;
  trackingNumber?: string | undefined;
  expectedDeliveryDate?: string | null | undefined;
  shippingCost?: number | undefined;
  notes?: string | undefined;
  referenceUrl?: string | undefined;
}

export interface DeliverInput {
  idempotencyKey?: string;
  codCollected?: boolean | undefined;
  codAmount?: number | undefined;
  codMethod?: "cash" | "bangla_qr" | "card" | "sslcommerz" | undefined;
  codReference?: string | undefined;
}

export interface MarkPaidInput {
  method?: "cash" | "bangla_qr" | "card" | "sslcommerz" | undefined;
  reference?: string | undefined;
  amount?: number | undefined;
}
