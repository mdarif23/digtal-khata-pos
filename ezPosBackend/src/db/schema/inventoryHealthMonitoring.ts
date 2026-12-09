import { sql } from "drizzle-orm";
import { boolean, date, doublePrecision, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";

export const inventoryHealthMonitorSettings = pgTable("inventory_health_monitor_settings", {
  businessId: integer("business_id").primaryKey().references(() => businesses.id, { onDelete: "cascade" }),
  settings: jsonb().$type<Record<string, unknown>>().notNull(),
  lastSummaryDay: date("last_summary_day", { mode: "string" }),
});

export const inventoryHealthSnapshotDays = pgTable("inventory_health_snapshot_days", {
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  localDay: date("local_day", { mode: "string" }).notNull(),
  capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
  timezone: text().notNull(),
  currency: text().notNull(),
  methodologyVersion: integer("methodology_version").notNull(),
  locationIds: integer("location_ids").array().notNull(),
  score: integer(),
  turnover: doublePrecision(),
}, (table) => [primaryKey({ columns: [table.businessId, table.localDay] })]);

export const inventoryHealthSnapshots = pgTable("inventory_health_snapshots", {
  businessId: integer("business_id").notNull(),
  localDay: date("local_day", { mode: "string" }).notNull(),
  locationId: integer("location_id").notNull(),
  metrics: jsonb().$type<Record<string, unknown>>().notNull(),
}, (table) => [
  primaryKey({ columns: [table.businessId, table.locationId, table.localDay] }),
  foreignKey({ columns: [table.businessId, table.localDay],
    foreignColumns: [inventoryHealthSnapshotDays.businessId, inventoryHealthSnapshotDays.localDay],
    name: "inventory_health_snapshots_business_id_local_day_fkey" }).onDelete("cascade"),
  foreignKey({ columns: [table.locationId, table.businessId],
    foreignColumns: [locations.id, locations.businessId], name: "inventory_health_snapshots_location_id_business_id_fkey" }).onDelete("cascade"),
]);

export const inventoryHealthAlerts = pgTable("inventory_health_alerts", {
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  kind: text().notNull(),
  subject: text().notNull(),
  evidence: jsonb().$type<Record<string, unknown>>().notNull(),
  active: boolean().default(true).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  lastSentFingerprint: text("last_sent_fingerprint"),
}, (table) => [
  primaryKey({ columns: [table.businessId, table.locationId, table.kind, table.subject] }),
  foreignKey({ columns: [table.locationId, table.businessId],
    foreignColumns: [locations.id, locations.businessId], name: "inventory_health_alerts_location_id_business_id_fkey" }).onDelete("cascade"),
  index("inventory_health_alerts_active_idx").on(table.businessId, table.locationId, table.lastSeenAt.desc()).where(sql`${table.active}`),
]);
