import { sql } from "drizzle-orm";
import { check, date, foreignKey, index, integer, jsonb, numeric, pgTable, serial, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { purchaseReceivingRecords } from "./purchaseReceivingRecords.js";
import { suppliers } from "./suppliers.js";
import { users } from "./users.js";

export type ScoreWeights = Record<"pricing" | "delivery" | "quality" | "fulfillment" | "commercial", number>;

export const supplierQualityReviews = pgTable("supplier_quality_reviews", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  receiptId: integer("receipt_id").notNull(),
  purchaseItemId: integer("purchase_item_id").notNull(),
  revision: integer().notNull(),
  inspectedQuantity: numeric("inspected_quantity", { precision: 12, scale: 3, mode: "number" }).notNull(),
  supplierDefects: numeric("supplier_defects", { precision: 12, scale: 3, mode: "number" }).notNull(),
  otherDefects: numeric("other_defects", { precision: 12, scale: 3, mode: "number" }).notNull(),
  unattributedDefects: numeric("unattributed_defects", { precision: 12, scale: 3, mode: "number" }).notNull(),
  evidence: varchar({ length: 1000 }).notNull(),
  verifiedBy: integer("verified_by").notNull().references(() => users.id),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("supplier_quality_reviews_revision_uq").on(t.businessId, t.receiptId, t.revision),
  foreignKey({ name: "supplier_quality_reviews_receipt_fk",
    columns: [t.receiptId, t.businessId, t.purchaseItemId],
    foreignColumns: [purchaseReceivingRecords.id, purchaseReceivingRecords.businessId, purchaseReceivingRecords.purchaseItemId] }),
  check("supplier_quality_reviews_quantities_check", sql`${t.inspectedQuantity} > 0 AND ${t.supplierDefects} >= 0
    AND ${t.otherDefects} >= 0 AND ${t.unattributedDefects} >= 0
    AND ${t.supplierDefects} + ${t.otherDefects} + ${t.unattributedDefects} <= ${t.inspectedQuantity}`),
]);

export const supplierScoreSettings = pgTable("supplier_score_settings", {
  businessId: integer("business_id").primaryKey().references(() => businesses.id),
  revision: integer().notNull(),
  weights: jsonb().$type<ScoreWeights>().notNull(),
  lateToleranceDays: integer("late_tolerance_days").notNull(),
  targetPaymentDays: integer("target_payment_days").notNull(),
  targetAdvancePercent: integer("target_advance_percent").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("supplier_score_settings_target_check", sql`${t.lateToleranceDays} BETWEEN 0 AND 14
    AND ${t.targetPaymentDays} BETWEEN 1 AND 365 AND ${t.targetAdvancePercent} BETWEEN 0 AND 100`),
]);

export const supplierScoreSnapshots = pgTable("supplier_score_snapshots", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  locationId: integer("location_id").notNull(),
  periodFrom: date("period_from").notNull(),
  periodTo: date("period_to").notNull(),
  capturedOn: date("captured_on").notNull(),
  rulesVersion: integer("rules_version").notNull(),
  settingsRevision: integer("settings_revision").notNull(),
  evidence: jsonb().$type<Record<string, unknown>>().notNull(),
  capturedBy: integer("captured_by").notNull().references(() => users.id),
  capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "supplier_score_snapshots_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_score_snapshots_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  unique("supplier_score_snapshots_day_uq").on(t.businessId, t.supplierId, t.locationId,
    t.periodFrom, t.periodTo, t.capturedOn, t.rulesVersion, t.settingsRevision),
  index("supplier_score_snapshots_recent_idx").on(t.businessId, t.supplierId, t.locationId, t.id.desc()),
]);
