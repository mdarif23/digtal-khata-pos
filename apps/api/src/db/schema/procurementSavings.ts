import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, numeric, pgTable, serial, text, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { locations } from "./locations.js";
import { users } from "./users.js";

export type SavingsEvidence = {
  sourceOrder: string;
  targetOrder: string;
  sourceSupplierName: string;
  targetSupplierName: string;
  variantName: string;
  sourceReceivedOn: string;
  sourceLandedDocumentId: number | null;
};

export const procurementSavingsBaselines = pgTable("procurement_savings_baselines", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  purchaseId: integer("purchase_id").notNull(),
  purchaseItemId: integer("purchase_item_id").notNull(),
  baselinePurchaseItemId: integer("baseline_purchase_item_id").notNull(),
  baselineSupplierId: integer("baseline_supplier_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  variantId: integer("variant_id").notNull(),
  quantity: numeric({ precision: 12, scale: 3 }).notNull(),
  currency: varchar({ length: 3 }).notNull(),
  baselineAmount: numeric("baseline_amount", { precision: 14, scale: 2 }).notNull(),
  plannedAmount: numeric("planned_amount", { precision: 14, scale: 2 }).notNull(),
  category: varchar({ length: 26 }).$type<"supplier_switch" | "negotiated_price" | "transportation" | "other_acquisition">().notNull(),
  methodology: varchar({ length: 40 }).notNull(),
  evidence: jsonb().$type<SavingsEvidence>().notNull(),
  reason: text().notNull(),
  approvedBy: integer("approved_by").notNull().references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // Evidence is retained if a source order is missing after a restore. The live target is always rejoined by tenant, location and identity.
  foreignKey({ name: "procurement_savings_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  unique("procurement_savings_purchase_line_uq").on(t.businessId, t.purchaseItemId),
  index("procurement_savings_location_idx").on(t.businessId, t.locationId, t.approvedAt.desc(), t.id.desc()),
  check("procurement_savings_values_ck", sql`${t.quantity} > 0 AND ${t.quantity} < 'Infinity'::numeric
    AND ${t.baselineAmount} > ${t.plannedAmount} AND ${t.baselineAmount} < 'Infinity'::numeric AND ${t.plannedAmount} >= 0
    AND ${t.purchaseItemId} <> ${t.baselinePurchaseItemId}
    AND ${t.category} IN ('supplier_switch','negotiated_price','transportation','other_acquisition')`),
]);
