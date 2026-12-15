import {
  index,
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  timestamp,
  unique, uuid, smallint,
  varchar,
} from "drizzle-orm/pg-core";
import {
  integrationPlatformEnum,
  integrationStatusEnum,
} from "./commerceEnums.js";
import { businesses } from "./businesses.js";
import { users } from "./users.js";
import { locations } from "./locations.js";

export const channelOperationReceipts = pgTable("channel_operation_receipts", {
  operationId:uuid("operation_id").primaryKey(),
  businessId:integer("business_id").notNull().references(()=>businesses.id,{onDelete:"cascade"}),
  actorId:integer("actor_id").notNull().references(()=>users.id,{onDelete:"cascade"}),
  action:varchar("action",{length:48}).notNull(),
  httpStatus:smallint("http_status"),
  createdAt:timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
  finishedAt:timestamp("finished_at",{withTimezone:true}),
});

/**
 * A connected external storefront (WooCommerce store, custom website).
 * The commerce core never talks to a platform directly — everything goes
 * through platform adapters; this table is the adapter-neutral record.
 * Platform credentials live in integration_credentials (Phase 9.3),
 * encrypted at rest, never in this table.
 */
export const integrations = pgTable(
  "integrations",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    platform: integrationPlatformEnum("platform").notNull(),
    name: varchar({ length: 120 }).notNull(),
    storeUrl: varchar("store_url", { length: 255 }),
    /** Which ezPos location fulfills this channel's orders. */
    locationId: integer("location_id").references(() => locations.id, {
      onDelete: "set null",
    }),
    status: integrationStatusEnum("status").default("connected").notNull(),
    /** Legacy connections route by secret. New callbacks use a separate opaque token. */
    webhookToken: varchar("webhook_token", { length: 64 }).unique(),
    webhookSecret: varchar("webhook_secret", { length: 64 }).unique(),
    /** Per-field-group sync direction policy (see architecture doc §7). */
    syncPolicy: jsonb("sync_policy")
      .$type<Record<string, string>>(),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    /** Outbound customer push (Module 12) — requires explicit approval even for legacy rows. */
    customerSyncEnabled: boolean("customer_sync_enabled")
      .notNull()
      .default(false),
    customerSyncedAt: timestamp("customer_synced_at", { withTimezone: true }),
    syncAfter:timestamp("sync_after",{withTimezone:true}).defaultNow().notNull(),
    orderCursor:timestamp("order_cursor",{withTimezone:true}),
    verifiedAt:timestamp("verified_at",{withTimezone:true}),
    hookIds:integer("hook_ids").array().notNull().default([]),
    health: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index("integrations_business_idx").on(table.businessId),
    unique("integrations_id_business_uq").on(table.id, table.businessId),
  ],
);
