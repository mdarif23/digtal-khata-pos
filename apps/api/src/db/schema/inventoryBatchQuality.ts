import { date, doublePrecision, integer, numeric, pgTable, serial, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

// SQL migration defines the composite ownership constraints and cross-field checks.
export const inventoryLotRecalls = pgTable("inventory_lot_recalls", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  lotId: integer("lot_id").notNull(),
  variantId: integer("variant_id").notNull(),
  requestKey: uuid("request_key").notNull(),
  reason: varchar("reason", { length: 500 }).notNull(),
  actorUserId: integer("actor_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const inventoryBatchQualityCases = pgTable("inventory_batch_quality_cases", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  batchId: integer("batch_id").notNull(),
  serialNumber: varchar("serial_number", { length: 100 }),
  openQuantity: doublePrecision("open_quantity").notNull(),
});

export const inventoryBatchQualityEvents = pgTable("inventory_batch_quality_events", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  batchId: integer("batch_id").notNull(),
  serialNumber: varchar("serial_number", { length: 100 }),
  locationId: integer("location_id").notNull(),
  caseId: integer("case_id"),
  actorUserId: integer("actor_user_id").notNull(),
  action: varchar("action", { length: 16 }).$type<"quarantine" | "release" | "dispose">().notNull(),
  quantity: doublePrecision("quantity").notNull(),
  unitCost: numeric("unit_cost", { precision: 14, scale: 6, mode: "number" }),
  reason: varchar("reason", { length: 500 }).notNull(),
  requestKey: uuid("request_key").notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const inventoryBatchReviews = pgTable("inventory_batch_reviews", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  batchId: integer("batch_id").notNull(),
  kind: varchar("kind", { length: 24 }).notNull(),
  reason: varchar("reason", { length: 500 }).notNull(),
  actorUserId: integer("actor_user_id"),
  lotId: integer("lot_id"),
  saleId: integer("sale_id"),
  returnId: integer("return_id"),
  dueOn: date("due_on"),
  quantity: doublePrecision("quantity"),
  amount: numeric("amount", { precision: 18, scale: 2, mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
