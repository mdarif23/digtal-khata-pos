import { storefronts } from "./storefronts.js";
import { uuid } from "drizzle-orm/pg-core";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgSequence,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core";
import {
  fulfillmentStatusEnum,
  saleChannelEnum,
} from "./commerceEnums.js";
import { integrations } from "./integrations.js";
import { sql } from "drizzle-orm";
import { customers } from "./customers.js";
import { businesses } from "./businesses.js";
import { users } from "./users.js";
import { locations } from "./locations.js";
export const paymentStatusEnum = pgEnum("payment_status", [
  "paid",
  "partial",
  "unpaid",
]);
export const saleStatusEnum = pgEnum("sale_status", [
  "pending",
  "completed",
  "held",
  "cancelled",
  "refunded",
]);
export const saleInvoiceNumberSeq = pgSequence("sale_invoice_number_seq", {
  startWith: 1,
  increment: 1,
});
export const sales = pgTable(
  "sales",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    status: saleStatusEnum("status").default("completed").notNull(),
    /** Sales channel (Phase 9): unified orders, distinguishable origin. */
    channel: saleChannelEnum("channel").default("pos").notNull(),
    counterDelivery: boolean("counter_delivery").notNull().default(false),
    integrationId: integer("integration_id").references(
      () => integrations.id,
      { onDelete: "set null" },
    ),
    externalCustomerId: varchar("external_customer_id", { length: 32 }),
    externalOrderId: varchar("external_order_id", { length: 100 }),
    externalOrderNumber: varchar("external_order_number", { length: 100 }),
    /** Durable entity identity independent of invoice and checkout retry keys. */
    syncUuid: uuid("sync_uuid").defaultRandom().notNull(),
    /**
     * Duplicate-submission protection (offline replays included). Unique per
     * BUSINESS — see sales_idempotency_key_business_unique below; the old
     * plain column-level .unique() (a GLOBAL constraint) was migration 0015
     * and must not be regenerated.
     */
    idempotencyKey: varchar("idempotency_key", { length: 120 }),
    /**
     * SHA-256 of the canonical sale payload that first used the idempotency
     * key. A replay with the same key but different sale data is a client
     * bug (or tampering) and is rejected instead of silently returning the
     * original sale. NULL for legacy rows and keys without binding.
     */
    idempotencyPayloadHash: varchar("idempotency_payload_hash", {
      length: 64,
    }),
    /**
     * Terminal attribution (multi-terminal Phase 1). The registering PC that
     * rang the sale. Nullable: storefront/WooCommerce orders and legacy rows
     * have none. The composite (terminal_id, business_id) →
     * pos_terminals (id, business_id) FK is created in migration
     * 0049 — declared only there because posTerminals.ts already imports
     * this file (hardware_commands.sale_id), and the eager foreignKey()
     * helper cannot tolerate that import cycle.
     */
    terminalId: integer("terminal_id"),
    /**
     * LAN sync bookkeeping (Phase 2, inert on the cloud): the LOCAL server
     * marks a sale synced_at once its op was applied upstream; sync_attempts
     * dead-letters poison ops. NULL synced_at on the cloud always — replicas
     * arrive through /api/sync/ops, not the outbox scan.
     */
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    syncAttempts: integer("sync_attempts").default(0).notNull(),
    /**
     * Exchange transactions (Module 5): the replacement sale references the
     * original. Composite FK keeps the tenant guarantee; NULL for normal
     * sales. The original's refund rows + this sale's items tell the whole
     * exchange story.
     */
    exchangeOfSaleId: integer("exchange_of_sale_id"),
    /** Register attribution for staff performance (Module 15). */
    cashierUserId: integer("cashier_user_id").references(() => users.id),
    /** Phase 5 (Feature 13): the attributed salesperson (snapshot). */
    salespersonUserId: integer("salesperson_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    commissionCalculatedAt: timestamp("commission_calculated_at", { withTimezone: true }),
    commissionAttribution: jsonb("commission_attribution").$type<{
      membershipId: number;
      userId: number;
      shareBps: number;
    }[]>(),
    salespersonAssignedAt: timestamp("salesperson_assigned_at", {
      withTimezone: true,
    }),
    salespersonAssignedBy: integer("salesperson_assigned_by").references(() => users.id, {
      onDelete: "set null",
    }),
    /**
     * Online order ownership (Flexible Operating Model, migration 0088): the
     * employee currently responsible for fulfilling this order (NULL =
     * unassigned). Operational owner only — commission attribution stays in
     * salesperson_*. History lives in sale_order_events, so reassignment
     * never rewrites the past.
     */
    assignedToUserId: integer("assigned_to_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }),
    assignedByUserId: integer("assigned_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /**
     * Customer group AT SALE TIME (pricing, migration 0063) for group
     * profitability reporting. Snapshot — deliberately NO foreign key:
     * deleting a group must never rewrite historical sales.
     */
    customerGroupId: integer("customer_group_id"),
    fulfillmentStatus: fulfillmentStatusEnum("fulfillment_status")
      .default("unfulfilled")
      .notNull(),
    refundDeliveryOnFullReturn: boolean("refund_delivery_on_full_return").notNull().default(false),
    originStorefrontId: integer("origin_storefront_id"),
    storefrontSession: uuid("storefront_session"),
    pickupStorefrontId: integer("pickup_storefront_id"),
    codConfirmBy: timestamp("cod_confirm_by",{withTimezone:true}),
    gatewayExpiresAt: timestamp("gateway_expires_at",{withTimezone:true}),
    pickupReadyHours: integer("pickup_ready_hours"),
    pickupExpiresAt: timestamp("pickup_expires_at", { withTimezone: true }),
    pickupCode: varchar("pickup_code", { length: 12 }),
    // Owning outlet for this transaction. Nullable for legacy rows; the
    // application always sets it on new writes. Composite FK guarantees the
    // location belongs to the same business.
    locationId: integer("location_id"),
    invoiceNumber: varchar("invoice_number", { length: 50 })
      .notNull()
      .default(
        sql`'INV-' || to_char(CURRENT_DATE, 'YYYY') || '-' ||
        lpad(nextval('sale_invoice_number_seq')::text, 6, '0')`,
      ),
    saleDate: timestamp("purchase_date").defaultNow().notNull(),
    collectionDueDate: date("collection_due_date"),
    collectionDueEvidence: varchar("collection_due_evidence", { length: 500 }),
    subtotal: numeric({ precision: 10, scale: 2, mode: "number" }),
    discount: numeric({ precision: 10, scale: 2, mode: "number" }).default(0),
    vat: numeric({ precision: 10, scale: 2, mode: "number" }).default(0),
    finalTotal: numeric("final_total", {
      precision: 10,
      scale: 2,
      mode: "number",
    }),
    paymentStatus: paymentStatusEnum("payment_status").default("paid").notNull(),
    /** Delivery charge, included in final_total. */
    deliveryFee: numeric("delivery_fee", {
      precision: 10,
      scale: 2,
      mode: "number",
    }).default(0),
    dueAmount: numeric("due_amount", {
      precision: 10,
      scale: 2,
      mode: "number",
    }).default(0),
    /**
     * Order-time shipping snapshot (online orders). NULL for POS sales and
     * legacy online orders — the UI falls back to the customer record.
     * Editing the customer never rewrites these.
     */
    shippingName: varchar("shipping_name", { length: 150 }),
    shippingPhone: varchar("shipping_phone", { length: 30 }),
    shippingEmail: varchar("shipping_email", { length: 255 }),
    shippingAddress: text("shipping_address"),
    shippingCity: varchar("shipping_city", { length: 100 }),
    shippingArea: varchar("shipping_area", { length: 100 }),
    deliveryInstructions: text("delivery_instructions"),
    /** Commission charged by external channels (online profitability input). */
    marketplaceCommission: numeric("marketplace_commission", {
      precision: 10,
      scale: 2,
      mode: "number",
    }).default(0),
    note: text(),
    customerId: integer("customer_id").references(() => customers.id),
    /** Shopper account that placed a storefront order (nullable; guest = null). */
    shopperId: integer("shopper_id"),
    /**
     * P3 Phase 3 (E1-003, migration 0086): void bookkeeping. The invoice
     * number is NEVER released — its per-business unique index keeps it
     * reserved forever, and the cancelled row stays fully auditable.
     */
    cancelReason: varchar("cancel_reason", { length: 500 }),
    cancelledByUserId: integer("cancelled_by_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (table) => [
    index("sales_history_page_idx").on(table.businessId, table.createdAt.desc(), table.id.desc()),
    index("crm_woo_customer_sale_idx").on(table.businessId,table.integrationId,table.externalCustomerId)
      .where(sql`${table.channel}='woocommerce' AND ${table.externalCustomerId} IS NOT NULL`),
    index("crm_sales_scope_idx").on(table.businessId, table.locationId, table.createdAt.desc())
      .where(sql`${table.status} IN ('completed', 'refunded')`),
    index("crm_sales_customer_idx").on(table.businessId, table.customerId, table.createdAt.desc())
      .where(sql`${table.status} IN ('completed', 'refunded')`),
    check("sales_collection_due_pair_ck", sql`(${table.collectionDueDate} IS NULL) = (${table.collectionDueEvidence} IS NULL)`),
    foreignKey({
      columns: [table.locationId, table.businessId],
      foreignColumns: [locations.id, locations.businessId],
      name: "sales_location_business_fkey",
    }),
    index("sales_business_location_idx").on(table.businessId, table.locationId),
    foreignKey({name: "sales_origin_store_fk", columns:[table.businessId,table.originStorefrontId], foreignColumns:[storefronts.businessId,storefronts.id]}).onDelete("restrict"),
    check("sales_origin_shape", sql`(${table.originStorefrontId} IS NULL AND ${table.storefrontSession} IS NULL) OR
      (${table.originStorefrontId} IS NOT NULL AND ${table.channel}='custom_storefront' AND
      (${table.pickupStorefrontId} IS NULL OR ${table.pickupStorefrontId}=${table.originStorefrontId}))`),
    index("sales_origin_window_idx").on(table.businessId,table.originStorefrontId,table.createdAt).where(sql`${table.channel}='custom_storefront'`),
    index("sales_pickup_expiry_idx").on(table.pickupExpiresAt, table.id)
      .where(sql`${table.pickupStorefrontId} IS NOT NULL AND ${table.status} = 'pending'`),
    check("sales_pickup_shape_check", sql`(${table.pickupStorefrontId} IS NULL AND ${table.pickupExpiresAt} IS NULL AND ${table.pickupCode} IS NULL)
      OR (${table.pickupStorefrontId} IS NOT NULL AND ${table.pickupExpiresAt} IS NOT NULL AND ${table.locationId} IS NOT NULL AND ${table.channel} = 'custom_storefront')`),
    index("sales_business_id_idx").on(table.businessId),
    // Group-profitability reports aggregate by the sale-time group snapshot.
    index("sales_customer_group_idx").on(table.customerGroupId),
    // Online order list + profitability scans filter by channel over a date
    // range within a business.
    index("sales_business_channel_date_idx").on(
      table.businessId,
      table.channel,
      table.saleDate,
    ),
    // Candidate key for composite FKs from sale_items / sale_payments /
    // sale_refunds / serial_numbers.
    unique("sales_id_business_uq").on(table.id, table.businessId),
    // Per-business idempotency — matches the live constraint created by
    // migration 0015. Keep this name and shape in sync; the plain column
    // .unique() this replaces would collide two tenants' client keys.
    unique("sales_idempotency_key_business_unique").on(
      table.businessId,
      table.idempotencyKey,
    ),
    // Terminal-scoped sale history (multi-terminal Phase 1).
    index("sales_business_terminal_idx").on(table.businessId, table.terminalId),
    // Per-business invoice numbering — two businesses may both issue
    // INV-2026-000001. The application supplies numbers from
    // document_sequences; the global-sequence default remains until the
    // approved cleanup stage.
    unique("sales_business_invoice_unique").on(
      table.businessId,
      table.invoiceNumber,
    ),
  ],
);
