import { sql } from "drizzle-orm";
import { check, foreignKey, integer, jsonb, pgTable, primaryKey, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { purchases } from "./purchases.js";

export const purchaseWriteRequests = pgTable("purchase_write_requests", {
  businessId: integer("business_id").notNull(),
  operation: varchar("operation", { length: 16, enum: ["create", "receive"] }).notNull(),
  requestKey: uuid("request_key").notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  purchaseId: integer("purchase_id").notNull(),
  responseSnapshot: jsonb("response_snapshot").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ name: "purchase_write_requests_pk", columns: [table.businessId, table.operation, table.requestKey] }),
  check("purchase_write_requests_operation_check", sql`${table.operation} IN ('create', 'receive')`),
  foreignKey({
    name: "purchase_write_requests_purchase_fk",
    columns: [table.purchaseId, table.businessId],
    foreignColumns: [purchases.id, purchases.businessId],
  }),
]);
