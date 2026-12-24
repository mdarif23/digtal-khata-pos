import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgEnum, pgTable, serial, text, timestamp, unique } from "drizzle-orm/pg-core";
import { actionStatuses, recommendationTypes, type RecommendationEvidence } from "../../modules/inventoryHealth/inventoryHealth.actionRules.js";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { productVariants } from "./productVariants.js";
import { users } from "./users.js";

const actionType = pgEnum("inventory_health_action_type", recommendationTypes);
const actionStatus = pgEnum("inventory_health_action_status", actionStatuses);

export const inventoryHealthActions = pgTable("inventory_health_actions", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  locationId: integer("location_id").notNull(),
  variantId: integer("variant_id").notNull(),
  type: actionType().notNull(),
  sourceId: integer("source_id").notNull().default(0),
  evidence: jsonb().$type<RecommendationEvidence>().notNull(),
  status: actionStatus().notNull().default("open"),
  revision: integer().notNull().default(0),
  assigneeUserId: integer("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
  snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("inventory_health_action_key_uq").on(t.businessId, t.locationId, t.variantId, t.type, t.sourceId),
  unique("inventory_health_action_id_business_uq").on(t.id, t.businessId),
  foreignKey({ name: "inventory_health_action_location_fk", columns: [t.locationId, t.businessId],
    foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "inventory_health_action_variant_fk", columns: [t.variantId, t.businessId],
    foreignColumns: [productVariants.id, productVariants.businessId] }),
  check("inventory_health_action_source_check", sql`(${t.type} = 'supplier_return' AND ${t.sourceId} > 0) OR
    (${t.type} <> 'supplier_return' AND ${t.sourceId} = 0)`),
  check("inventory_health_action_snooze_check", sql`(${t.status} = 'snoozed') = (${t.snoozedUntil} IS NOT NULL)`),
]);

export const inventoryHealthActionEvents = pgTable("inventory_health_action_events", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  actionId: integer("action_id").notNull(),
  actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  fromStatus: actionStatus("from_status").notNull(),
  toStatus: actionStatus("to_status").notNull(),
  note: text(),
  fromAssigneeName: text("from_assignee_name"),
  toAssigneeName: text("to_assignee_name"),
  snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "inventory_health_action_event_parent_fk", columns: [t.actionId, t.businessId],
    foreignColumns: [inventoryHealthActions.id, inventoryHealthActions.businessId] }).onDelete("cascade"),
  index("inventory_health_action_event_history_idx").on(t.actionId, t.id),
]);
