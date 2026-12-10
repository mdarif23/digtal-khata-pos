import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { users } from "./users.js";
import { inventoryBatches } from "./inventoryBatches.js";

/**
 * Stock-count sessions (Module 2: barcode stocktaking + cycle counting).
 *
 * The session lines project the latest count. Observations retain the physical
 * count and system balance recorded under lock at each submission.
 *
 * Lifecycle: open → (counting happens in place) → completed | cancelled.
 * Approval (inventory.adjust) applies the deltas + writes movements + audit;
 * every line keeps counted_by/at and the session keeps approved_by.
 */
export const stockCountSessions = pgTable(
  "stock_count_sessions",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    locationId: integer("location_id").notNull(),
    status: varchar({ length: 20 }).notNull().default("open"),
    /** Optional label, e.g. "Cycle count — aisle 4". */
    note: text(),
    /** Filters applied at creation (for the report UI). */
    scope: jsonb().$type<{ categoryIds?: number[]; variantIds?: number[]; selection?: "random" | "high_value"; submissionBaseline?: boolean; blind?: boolean }>(),
    createdByUserId: integer("created_by_user_id")
      .notNull()
      .references(() => users.id),
    approvedByUserId: integer("approved_by_user_id").references(
      () => users.id,
    ),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.locationId, t.businessId],
      foreignColumns: [locations.id, locations.businessId],
      name: "stock_count_sessions_location_business_fkey",
    }),
    index("stock_count_sessions_business_idx").on(t.businessId, t.locationId),
    check(
      "stock_count_sessions_status_valid",
      sql`${t.status} in ('open','completed','cancelled')`,
    ),
  ],
);



export const stockCountLines = pgTable(
  "stock_count_lines",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    sessionId: integer("session_id").notNull(),
    variantId: integer("variant_id").notNull(),
    /** Preview at creation. For submission-based sessions it becomes the system balance at submission. */
    expectedQuantity: numeric("expected_quantity", { precision: 18, scale: 4, mode: "number" }).notNull(),
    /** Physical quantity entered by the counter; NULL = not counted yet. */
    countedQuantity: numeric("counted_quantity", { precision: 18, scale: 4, mode: "number" }),
    countedByUserId: integer("counted_by_user_id").references(() => users.id),
    countedAt: timestamp("counted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique("stock_count_lines_session_variant_unique").on(
      t.sessionId,
      t.variantId,
    ),
    index("stock_count_lines_session_idx").on(t.sessionId),
    unique("stock_count_lines_scoped_variant_uq").on(t.businessId, t.sessionId, t.variantId),
    check(
      "stock_count_lines_counted_nonnegative",
      sql`${t.countedQuantity} is null or ${t.countedQuantity} >= 0`,
    ),
  ],
);

export const stockCountObservations = pgTable("stock_count_observations", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  sessionId: integer("session_id").notNull(),
  variantId: integer("variant_id").notNull(),
  batchId: integer("batch_id"),
  previousId: integer("previous_id"),
  expectedQuantity: numeric("expected_quantity", { precision: 18, scale: 4, mode: "number" }).notNull(),
  countedQuantity: numeric("counted_quantity", { precision: 18, scale: 4, mode: "number" }).notNull(),
  missingSerialIds: jsonb("missing_serial_ids").$type<number[]>(),
  reason: text(),
  countedBy: integer("counted_by").notNull().references(() => users.id),
  countedAt: timestamp("counted_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("stock_count_observations_scope_id_uq").on(t.businessId, t.sessionId, t.variantId, t.id),
  index("stock_count_observations_latest_idx").on(t.businessId, t.sessionId, t.variantId, t.id.desc()),
  foreignKey({ name: "stock_count_observation_line_fk", columns: [t.businessId, t.sessionId, t.variantId],
    foreignColumns: [stockCountLines.businessId, stockCountLines.sessionId, stockCountLines.variantId] }).onDelete("cascade"),
  foreignKey({ name: "stock_count_observation_previous_fk", columns: [t.businessId, t.sessionId, t.variantId, t.previousId],
    foreignColumns: [t.businessId, t.sessionId, t.variantId, t.id] }),
  foreignKey({ name: "stock_count_observation_batch_fk", columns: [t.batchId, t.businessId],
    foreignColumns: [inventoryBatches.id, inventoryBatches.businessId] }),
  check("stock_count_observation_quantity_check", sql`${t.countedQuantity} >= 0`),
]);
