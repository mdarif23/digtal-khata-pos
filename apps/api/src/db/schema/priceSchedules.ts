import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, serial, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { priceLists } from "./priceLists.js";
import { users } from "./users.js";

export type ScheduledPriceTarget = {
  variantId: number;
  oldPrice: number;
  newPrice: number;
  historyId?: number;
};

export const scheduleStatuses = ["pending", "approved", "active", "applied", "ended", "failed", "rejected", "cancelled"] as const;

export const priceSchedules = pgTable("price_schedules", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  locationId: integer("location_id"),
  channel: varchar({ length: 20, enum: ["pos", "custom_storefront", "woocommerce"] }),
  priceListId: integer("price_list_id"),
  listRevision: integer("list_revision"),
  generatedListId: integer("generated_list_id"),
  status: varchar({ length: 12, enum: scheduleStatuses }).notNull().default("pending"),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }),
  timezone: varchar({ length: 64 }).notNull(),
  reason: text().notNull(),
  decisionReason: text("decision_reason"),
  result: jsonb().$type<{ changed?: number; restored?: number; superseded?: number; error?: string }>(),
  targets: jsonb().$type<ScheduledPriceTarget[]>().notNull(),
  requestedBy: integer("requested_by").references(() => users.id, { onDelete: "set null" }),
  decidedBy: integer("decided_by").references(() => users.id, { onDelete: "set null" }),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: "price_schedules_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "price_schedules_source_list_fk", columns: [t.priceListId, t.businessId], foreignColumns: [priceLists.id, priceLists.businessId] }),
  foreignKey({ name: "price_schedules_generated_list_fk", columns: [t.generatedListId, t.businessId], foreignColumns: [priceLists.id, priceLists.businessId] }),
  check("price_schedules_status_check", sql`${t.status} IN ('pending','approved','active','applied','ended','failed','rejected','cancelled')`),
  check("price_schedules_channel_check", sql`${t.channel} IN ('pos','custom_storefront','woocommerce')`),
  check("price_schedules_dates_check", sql`${t.endsAt} > ${t.startsAt}`),
  check("price_schedules_scoped_end_check", sql`${t.endsAt} IS NOT NULL OR num_nonnulls(${t.locationId},${t.channel},${t.priceListId}) = 0`),
  check("price_schedules_targets_check", sql`jsonb_array_length(${t.targets}) BETWEEN 1 AND 100`),
  index("price_schedules_business_status_idx").on(t.businessId, t.status, t.startsAt),
  index("price_schedules_due_start_idx").on(t.startsAt).where(sql`${t.status} = 'approved'`),
  index("price_schedules_due_end_idx").on(t.endsAt).where(sql`${t.status} = 'active'`),
  index("price_schedules_generated_list_idx").on(t.generatedListId).where(sql`${t.generatedListId} IS NOT NULL`),
]);
