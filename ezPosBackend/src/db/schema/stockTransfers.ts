import { sql } from "drizzle-orm";
import {
  boolean,
  jsonb,
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { productVariants } from "./productVariants.js";
import { users } from "./users.js";
import { inventoryStock } from "./inventoryStock.js";

export const stockTransferStatusEnum = pgEnum("stock_transfer_status", [
  "draft",
  "shipped",
  "partially_received",
  "received",
  "cancelled",
]);

export interface ShippedTransferLot {
  sourceBatchId: number;
  batchNumber?: string;
  quantity: number;
  purchasePrice: number;
  additionalCostPerUnit: number | null;
  acquiredOn: string | null;
  manufacturedOn: string | null;
  expiresOn: string | null;
  expiryKnown: boolean;
  serials: string[];
}

export type TransferCustodyLot = Omit<ShippedTransferLot, "sourceBatchId"> & { sourceBatchId: number | null };
export type TransferRequestedUnit = { quantity: number; unit: string; factor: number };
export type TransferPickLine = { itemId: number; quantity: number; batchId?: number | undefined; serials?: string[] | undefined;
  batches?: { id: number; number: string | null; quantity: number; expiresOn: string | null; serials: string[] }[] };
export type TransferPickManifest = { id: string; pickedBy: number; pickedAt: string; items: TransferPickLine[];
  packages?: number | undefined; packageReference?: string | undefined; shipmentWeight?: number | undefined;
  notes?: string | undefined };

const transferQuantity = (name: string) => numeric(name, { precision: 13, scale: 3, mode: "number" });

export const stockTransferLanes = pgTable("stock_transfer_lanes", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  sourceId: integer("source_id").notNull(),
  destinationId: integer("destination_id").notNull(),
  enabled: boolean().notNull().default(true),
  leadDays: integer("lead_days").notNull().default(0),
  fixedCost: numeric("fixed_cost", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  variableCost: numeric("variable_cost", { precision: 12, scale: 4, mode: "number" }).notNull().default(0),
  minimumQuantity: transferQuantity("minimum_quantity").notNull().default(0),
  maximumQuantity: transferQuantity("maximum_quantity"),
  autoDraft: boolean("auto_draft").notNull().default(false),
  reservationHours: integer("reservation_hours"),
  autoReserve: boolean("auto_reserve").notNull().default(false),
  lastAutoDraftDay: date("last_auto_draft_day"),
}, (t) => [
  unique("stock_transfer_lanes_pair_uq").on(t.businessId, t.sourceId, t.destinationId),
  foreignKey({ name: "stock_transfer_lanes_source_fk", columns: [t.sourceId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "stock_transfer_lanes_destination_fk", columns: [t.destinationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  check("stock_transfer_lanes_limits_check", sql`${t.sourceId} <> ${t.destinationId} AND ${t.leadDays} BETWEEN 0 AND 90
    AND ${t.fixedCost} >= 0 AND ${t.variableCost} >= 0 AND ${t.minimumQuantity} >= 0
    AND (${t.maximumQuantity} IS NULL OR (${t.maximumQuantity} > 0 AND ${t.maximumQuantity} >= ${t.minimumQuantity}))
    AND (NOT ${t.autoDraft} OR ${t.maximumQuantity} IS NOT NULL)`),
  check("stock_transfer_lane_reservation_policy_check", sql`
    (${t.reservationHours} IS NULL OR ${t.reservationHours} BETWEEN 1 AND 720)
    AND (NOT ${t.autoReserve} OR (${t.autoDraft} AND ${t.reservationHours} IS NOT NULL AND ${t.maximumQuantity} IS NOT NULL))
  `),
]);

/**
 * Inter-location stock transfer. Shipping deducts stock (and consumes FIFO
 * batches) at the source location; the destination stock is increased ONLY
 * when items are received. Shipped-but-unreceived quantities are the
 * in-transit balance (derived, never double-counted as stock).
 */
export const stockTransfers = pgTable(
  "stock_transfers",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    transferNumber: varchar("transfer_number", { length: 30 }).notNull(),
    requestId: uuid("request_id"),
    requestHash: varchar("request_hash", { length: 64 }),
    pendingPick: jsonb("pending_pick").$type<TransferPickManifest>(),
    reversalOfTransferId: integer("reversal_of_transfer_id"),
    fromLocationId: integer("from_location_id").notNull(),
    toLocationId: integer("to_location_id").notNull(),
    status: stockTransferStatusEnum("status").default("draft").notNull(),
    notes: text(),
    shippedAt: timestamp("shipped_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    /** Phase 4 (Feature 17): explicit authorization; ship auto-authorizes. */
    authorizedBy: integer("authorized_by").references(() => users.id, {
      onDelete: "set null",
    }),
    authorizedAt: timestamp("authorized_at", { withTimezone: true }),
    reservationExpiresAt: timestamp("reservation_expires_at", { withTimezone: true }),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index("stock_transfers_expiring_reservations_idx").on(table.reservationExpiresAt, table.id)
      .where(sql`${table.reservationExpiresAt} IS NOT NULL`),
    unique("stock_transfers_business_number_unique").on(
      table.businessId,
      table.transferNumber,
    ),
    unique("stock_transfers_id_business_uq").on(table.id, table.businessId),
    unique("stock_transfers_create_request_uq").on(table.businessId, table.requestId),
    index("stock_transfers_reversal_idx").on(table.businessId, table.reversalOfTransferId).where(sql`${table.reversalOfTransferId} IS NOT NULL`),
    foreignKey({ name: "stock_transfers_reversal_business_fk", columns: [table.reversalOfTransferId, table.businessId], foreignColumns: [table.id, table.businessId] }),
    check("stock_transfers_reversal_self_check", sql`${table.reversalOfTransferId} <> ${table.id}`),
    index("stock_transfers_business_status_idx").on(
      table.businessId,
      table.status,
    ),
    foreignKey({
      columns: [table.fromLocationId, table.businessId],
      foreignColumns: [locations.id, locations.businessId],
      name: "stock_transfers_from_location_business_fkey",
    }),
    foreignKey({
      columns: [table.toLocationId, table.businessId],
      foreignColumns: [locations.id, locations.businessId],
      name: "stock_transfers_to_location_business_fkey",
    }),
    check(
      "stock_transfers_different_locations_check",
      sql`${table.fromLocationId} <> ${table.toLocationId}`,
    ),
  ],
);

export const stockTransferItems = pgTable(
  "stock_transfer_items",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    transferId: integer("transfer_id").notNull(),
    variantId: integer("variant_id").notNull(),
    quantity: transferQuantity("quantity").notNull(),
    quantityShipped: transferQuantity("quantity_shipped").default(0).notNull(),
    quantityReceived: transferQuantity("quantity_received").default(0).notNull(),
    reservedStockId: integer("reserved_stock_id").references(() => inventoryStock.id),
    quantityReserved: transferQuantity("quantity_reserved").default(0).notNull(),
    requestedUnits: jsonb("requested_units").$type<TransferRequestedUnit[]>(),
    /** Weighted unit cost for display and receipts of legacy shipments. */
    unitCost: numeric("unit_cost", { precision: 10, scale: 2, mode: "number" })
      .notNull()
      .default(0),
    /** Phase 4: serial numbers shipped for serial-tracked variants. */
    serialNumbers: jsonb("serial_numbers").$type<string[]>(),
    shippedLots: jsonb("shipped_lots").$type<ShippedTransferLot[]>(),
  },
  (table) => [
    index("stock_transfer_items_transfer_idx").on(table.transferId),
    unique("stock_transfer_items_order_line_uq").on(table.businessId, table.transferId, table.id),
    index("stock_transfer_items_reserved_stock_idx").on(table.reservedStockId).where(sql`${table.quantityReserved} > 0`),
    check("stock_transfer_items_reservation_check", sql`${table.quantityReserved} >= 0 AND ${table.quantityReserved} + ${table.quantityShipped} <= ${table.quantity} AND (${table.quantityReserved} = 0) = (${table.reservedStockId} IS NULL)`),
    foreignKey({
      columns: [table.transferId, table.businessId],
      foreignColumns: [stockTransfers.id, stockTransfers.businessId],
      name: "stock_transfer_items_transfer_business_fkey",
    }),
    foreignKey({
      columns: [table.variantId, table.businessId],
      foreignColumns: [productVariants.id, productVariants.businessId],
      name: "stock_transfer_items_variant_business_fkey",
    }),
  ],
);

/**
 * Phase 4 (Feature 17): receive-time shortfalls recorded explicitly — the
 * shipped quantity that never arrived, with the receiver's reason. Tenancy
 * enforced via the composite FK to stock_transfers.
 */
export const transferDiscrepancies = pgTable(
  "transfer_discrepancies",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    transferId: integer("transfer_id").notNull(),
    itemId: integer("item_id").notNull(),
    shippedQty: transferQuantity("shipped_qty").notNull(),
    receivedQty: transferQuantity("received_qty").notNull(),
    difference: transferQuantity("difference").notNull(),
    reason: text(),
    recordedBy: integer("recorded_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("transfer_discrepancies_transfer_idx").on(table.transferId),
    foreignKey({
      columns: [table.transferId, table.businessId],
      foreignColumns: [stockTransfers.id, stockTransfers.businessId],
      name: "transfer_discrepancies_transfer_business_fkey",
    }),
  ],
);

export type TransferReceiptLine = {
  itemId: number;
  shipmentId?: number;
  received: number;
  damaged: number;
  missing: number;
  returned: number;
  quarantined?: number;
  reason: string | null;
  dispositionSerials?: string[] | undefined;
  receivedSerials?: string[] | undefined;
};

export const stockTransferShipments = pgTable("stock_transfer_shipments", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  transferId: integer("transfer_id").notNull(),
  requestId: uuid("request_id").notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  expectedDate: date("expected_date"),
  pickManifest: jsonb("pick_manifest").$type<TransferPickManifest>(),
  shippedBy: integer("shipped_by").notNull().references(() => users.id),
  shippedAt: timestamp("shipped_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("stock_transfer_shipments_order_id_uq").on(t.businessId, t.transferId, t.id),
  unique("stock_transfer_shipments_request_uq").on(t.businessId, t.transferId, t.requestId),
  foreignKey({ name: "stock_transfer_shipments_order_fk", columns: [t.businessId, t.transferId],
    foreignColumns: [stockTransfers.businessId, stockTransfers.id] }),
]);

export const stockTransferShipmentItems = pgTable("stock_transfer_shipment_items", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  transferId: integer("transfer_id").notNull(),
  shipmentId: integer("shipment_id").notNull(),
  itemId: integer("item_id").notNull(),
  quantity: transferQuantity("quantity").notNull(),
  quantityResolved: transferQuantity("quantity_resolved").notNull().default(0),
  resolvedSerials: jsonb("resolved_serials").$type<string[]>().notNull().default([]),
  lots: jsonb().$type<ShippedTransferLot[]>().notNull(),
}, (t) => [
  unique("stock_transfer_shipment_items_line_uq").on(t.businessId, t.transferId, t.shipmentId, t.itemId),
  check("stock_transfer_shipment_items_quantity_check", sql`${t.quantity} > 0 AND ${t.quantityResolved} BETWEEN 0 AND ${t.quantity}`),
  foreignKey({ name: "stock_transfer_shipment_items_shipment_fk", columns: [t.businessId, t.transferId, t.shipmentId],
    foreignColumns: [stockTransferShipments.businessId, stockTransferShipments.transferId, stockTransferShipments.id] }),
  foreignKey({ name: "stock_transfer_shipment_items_order_line_fk", columns: [t.businessId, t.transferId, t.itemId],
    foreignColumns: [stockTransferItems.businessId, stockTransferItems.transferId, stockTransferItems.id] }),
]);

export const stockTransferExceptions = pgTable("stock_transfer_exceptions", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  transferId: integer("transfer_id").notNull(),
  itemId: integer("item_id").notNull(),
  shipmentId: integer("shipment_id"),
  kind: varchar({ length: 12 }).$type<"damaged" | "missing" | "expired">().notNull(),
  quantity: transferQuantity("quantity").notNull(),
  lots: jsonb().$type<TransferCustodyLot[]>().notNull(),
  reason: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolvedBy: integer("resolved_by").references(() => users.id),
  resolution: text(),
  resolutionKind: varchar("resolution_kind", { length: 16 }).$type<"written_off" | "received" | "returned">(),
}, (t) => [
  index("stock_transfer_exceptions_order_idx").on(t.businessId, t.transferId),
  check("stock_transfer_exceptions_kind_check", sql`${t.kind} IN ('damaged', 'missing', 'expired') AND ${t.quantity} > 0`),
  check("stock_transfer_exception_resolution_kind_check", sql`${t.resolutionKind} IN ('written_off', 'received', 'returned')`),
  foreignKey({ name: "stock_transfer_exceptions_line_fk", columns: [t.businessId, t.transferId, t.itemId],
    foreignColumns: [stockTransferItems.businessId, stockTransferItems.transferId, stockTransferItems.id] }),
  foreignKey({ name: "stock_transfer_exceptions_shipment_fk", columns: [t.businessId, t.transferId, t.shipmentId],
    foreignColumns: [stockTransferShipments.businessId, stockTransferShipments.transferId, stockTransferShipments.id] }),
]);

export const stockTransferReceipts = pgTable("stock_transfer_receipts", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  transferId: integer("transfer_id").notNull(),
  requestId: uuid("request_id").notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  lines: jsonb().$type<TransferReceiptLine[]>().notNull(),
  receivedBy: integer("received_by").notNull().references(() => users.id),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("stock_transfer_receipts_request_uq").on(t.businessId, t.transferId, t.requestId),
  index("stock_transfer_receipts_transfer_idx").on(t.businessId, t.transferId, t.id),
  foreignKey({ name: "stock_transfer_receipts_transfer_fk", columns: [t.transferId, t.businessId],
    foreignColumns: [stockTransfers.id, stockTransfers.businessId] }),
]);
