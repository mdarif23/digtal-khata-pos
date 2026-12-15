import { sql } from "drizzle-orm";
import { check, date, foreignKey, index, integer, jsonb, pgTable, serial, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import { locations } from "./locations.js";
import { purchases } from "./purchases.js";
import { suppliers } from "./suppliers.js";
import { users } from "./users.js";

export const purchaseDeliveryCommitments = pgTable("purchase_delivery_commitments", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  purchaseId: integer("purchase_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  locationId: integer("location_id").notNull(),
  purchaseRevision: integer("purchase_revision").notNull(),
  promisedDate: date("promised_date").notNull(),
  confirmedOn: date("confirmed_on").notNull(),
  source: varchar({ length: 20 }).notNull(),
  revisionCause: varchar("revision_cause", { length: 20 }),
  evidenceNote: varchar("evidence_note", { length: 500 }).notNull(),
  orderedLines: jsonb("ordered_lines").$type<{ purchaseItemId: number; variantId: number; orderedBaseQuantity: number }[]>().notNull(),
  requestId: uuid("request_id").notNull(),
  recordedBy: integer("recorded_by").notNull().references(() => users.id),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("purchase_delivery_commitments_request_uq").on(t.businessId, t.purchaseId, t.requestId),
  index("purchase_delivery_commitments_history_idx").on(t.businessId, t.purchaseId, t.id),
  check("purchase_delivery_commitments_source_check", sql`${t.source} IN ('phone', 'email', 'whatsapp', 'in_person', 'other')`),
  check("purchase_delivery_commitments_cause_check", sql`${t.revisionCause} IN ('supplier_delay', 'buyer_requested', 'agreed_change', 'unknown')`),
  foreignKey({ name: "purchase_delivery_commitments_purchase_fk", columns: [t.purchaseId, t.businessId], foreignColumns: [purchases.id, purchases.businessId] }),
  foreignKey({ name: "purchase_delivery_commitments_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "purchase_delivery_commitments_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
]);
