import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, primaryKey, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

export const aiUsageRequests = pgTable("ai_usage_requests", {
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  requestId: uuid("request_id").notNull(),
  actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  provider: varchar({ length: 64 }).notNull(),
  model: varchar({ length: 64 }).notNull(),
  status: varchar({ length: 16 }).$type<"reserved" | "settled" | "indeterminate">().notNull(),
  tokens: bigint({ mode: "number" }).notNull(),
  costMicros: bigint("cost_micros", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.businessId, table.requestId] }),
  index("ai_usage_requests_business_created_idx").on(table.businessId, table.createdAt),
  check("ai_usage_requests_state_check", sql`
    ${table.tokens} >= 0 AND ${table.costMicros} >= 0 AND ${table.expiresAt} > ${table.createdAt}
    AND ((${table.status} = 'reserved' AND ${table.finishedAt} IS NULL)
      OR (${table.status} IN ('settled', 'indeterminate') AND ${table.finishedAt} IS NOT NULL))
  `),
]);
