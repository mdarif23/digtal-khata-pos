import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  numeric,
  pgTable,
  serial,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";

/**
 * Product Demand Tracker (migration 0099).
 *
 * Three grains, one purpose: record what customers ask for that the shop
 * does not have, aggregate repeats into ONE canonical demand, and carry a
 * workflow that ends in a real purchase.
 *
 * - `product_demands` — the canonical requested product. Aggregation happens
 *   through the UNIQUE (business_id, normalized_key) constraint: only exact
 *   normalized names auto-group; fuzzy matches are suggestions the staff
 *   merge explicitly. Demand LEVEL is never stored — it is computed from
 *   product_demand_settings thresholds at read time (thresholds are
 *   configurable; stored levels would rot).
 * - `product_demand_requests` — immutable individual customer requests.
 *   Never deleted; merges only repoint demand_id. customer_id NULL = the
 *   walk-in/anonymous case (customers require name+phone, anonymous
 *   requesters must not be forced into a record).
 * - `product_demand_status_history` — every workflow change with actor and
 *   reason. Merge events and receive-driven transitions land here too.
 * - `product_demand_settings` — per-business thresholds (defaults 2/3/5).
 *
 * Workflow status (`new → under_review → approved → ordered →
 * partially_received → available`, terminal `rejected|dismissed`) is
 * separate from demand level by design: a High demand can sit Under Review.
 *
 * Cross-domain columns (category_id, brand_id, product_id, variant_id,
 * linked_purchase_id) follow the product_warranty_configs precedent: plain
 * integers validated in the service, not FK-wired, so demand lifecycle never
 * couples to another module's delete semantics. Every query is business-
 * scoped; foreign ids read as missing (404).
 */

export const productDemands = pgTable(
  "product_demands",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    /** As first recorded (English or Bangla), never rewritten by merges. */
    name: varchar("name", { length: 100 }).notNull(),
    /** Normalized for exact-duplicate aggregation (unique per business). */
    normalizedKey: varchar("normalized_key", { length: 120 }).notNull(),
    categoryId: integer("category_id"),
    brandId: integer("brand_id"),
    modelSpec: varchar("model_spec", { length: 120 }),
    status: varchar("status", { length: 30 }).notNull().default("new"),
    /** Snapshot at last request/link: catalog_missing | out_of_stock_here |
     *  unavailable_here | inactive | in_stock_here. */
    availabilityClass: varchar("availability_class", { length: 30 }),
    /** Set by link-product / create-product (demand → catalog). */
    productId: integer("product_id"),
    variantId: integer("variant_id"),
    /** Claim guard: set in the SAME transaction as PO creation so a retried
     *  create-purchase-order cannot mint two POs. */
    linkedPurchaseId: integer("linked_purchase_id"),
    // --- Metrics maintained from product_demand_requests (recomputed in
    // --- the same transaction as every request/merge write).
    requestCount: integer("request_count").notNull().default(0),
    uniqueCustomerCount: integer("unique_customer_count").notNull().default(0),
    anonymousRequestCount: integer("anonymous_request_count").notNull().default(0),
    totalRequestedQuantity: integer("total_requested_quantity").notNull().default(0),
    confirmedInterestCount: integer("confirmed_interest_count").notNull().default(0),
    estimatedBudgetMax: numeric("estimated_budget_max", { precision: 12, scale: 2 }),
    firstRequestedAt: timestamp("first_requested_at", { withTimezone: true }),
    lastRequestedAt: timestamp("last_requested_at", { withTimezone: true }),
    /** Merge target when this row was folded into another demand. */
    mergedIntoId: integer("merged_into_id"),
    createdBy: integer("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique("product_demands_business_key_unique").on(
      t.businessId,
      t.normalizedKey,
    ),
    index("product_demands_business_status_idx").on(t.businessId, t.status),
    index("product_demands_business_last_requested_idx").on(
      t.businessId,
      t.lastRequestedAt,
    ),
    index("product_demands_product_idx").on(t.productId),
    index("product_demands_linked_purchase_idx").on(t.linkedPurchaseId),
  ],
);

export const productDemandRequests = pgTable(
  "product_demand_requests",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    demandId: integer("demand_id")
      .notNull()
      .references(() => productDemands.id, { onDelete: "cascade" }),
    locationId: integer("location_id").notNull(),
    /** NULL = anonymous walk-in; typed contact fields carry the trail. */
    customerId: integer("customer_id"),
    customerName: varchar("customer_name", { length: 120 }),
    contactPhone: varchar("contact_phone", { length: 20 }),
    contactEmail: varchar("contact_email", { length: 255 }),
    quantity: integer("quantity").notNull().default(1),
    estimatedBudget: numeric("estimated_budget", { precision: 12, scale: 2 }),
    notes: varchar("notes", { length: 300 }),
    /** none | interested | wants_notification | no_longer_interested */
    interestStatus: varchar("interest_status", { length: 20 })
      .notNull()
      .default("none"),
    /** One "arrived" customer notification per request (comms dedup guard). */
    notificationSentAt: timestamp("notification_sent_at", { withTimezone: true }),
    /** pos_quick | dashboard */
    source: varchar("source", { length: 20 }).notNull().default("pos_quick"),
    recordedBy: integer("recorded_by").notNull(),
    /** Client-supplied duplicate-submission guard; replay returns the
     *  original request via the unique index below (NULLs stay distinct). */
    clientToken: uuid("client_token"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("product_demand_requests_demand_created_idx").on(
      t.demandId,
      t.createdAt,
    ),
    index("product_demand_requests_business_location_idx").on(
      t.businessId,
      t.locationId,
      t.createdAt,
    ),
    index("product_demand_requests_customer_idx").on(t.customerId),
    unique("product_demand_requests_business_client_token_unique").on(
      t.businessId,
      t.clientToken,
    ),
  ],
);

export const productDemandStatusHistory = pgTable(
  "product_demand_status_history",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    demandId: integer("demand_id")
      .notNull()
      .references(() => productDemands.id, { onDelete: "cascade" }),
    fromStatus: varchar("from_status", { length: 30 }),
    toStatus: varchar("to_status", { length: 30 }).notNull(),
    /** NULL = system (receive hook, scheduled jobs). */
    changedBy: integer("changed_by"),
    reason: varchar("reason", { length: 300 }),
    relatedPurchaseId: integer("related_purchase_id"),
    relatedProductId: integer("related_product_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("product_demand_status_history_demand_created_idx").on(
      t.demandId,
      t.createdAt,
    ),
  ],
);

export const productDemandSettings = pgTable(
  "product_demand_settings",
  {
    businessId: integer("business_id")
      .primaryKey()
      .references(() => businesses.id, { onDelete: "cascade" }),
    potentialThreshold: integer("potential_threshold").notNull().default(2),
    highThreshold: integer("high_threshold").notNull().default(3),
    veryHighThreshold: integer("very_high_threshold").notNull().default(5),
    ownerNotificationsEnabled: boolean("owner_notifications_enabled")
      .notNull()
      .default(true),
    /** 0 = stale-review reminders off. */
    staleReviewDays: integer("stale_review_days").notNull().default(7),
    updatedBy: integer("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      "product_demand_settings_thresholds_check",
      sql`${t.potentialThreshold} >= 1 AND ${t.potentialThreshold} < ${t.highThreshold} AND ${t.highThreshold} < ${t.veryHighThreshold}`,
    ),
  ],
);
