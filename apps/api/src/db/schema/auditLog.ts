import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

/**
 * General-purpose audit trail for business-scoped financial operations
 * (sale created, refunds issued, payment verification outcomes, register
 * movements). Platform-owner actions live in saas_admin_audit; subscription
 * lifecycle changes land in subscription_events.
 *
 * Written transactionally with the operation it describes (see
 * services/audit.ts) so an audit entry can never be lost while the change
 * it describes commits — or recorded for a change that rolled back.
 *
 * metadata is deliberately shallow and non-sensitive: amounts, statuses and
 * identifiers only. NEVER store payment references, gateway tokens, or
 * credentials here.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id").references(() => businesses.id, {
      onDelete: "set null",
    }),
    /** null = performed by the system (jobs, gateway IPN callbacks). */
    actorUserId: integer("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** Snapshot of the server-resolved membership, retained after membership removal. */
    actorMembershipId: integer("actor_membership_id"),
    action: varchar({ length: 80 }).notNull(), // e.g. "sale.create", "sale.refund"
    entityType: varchar("entity_type", { length: 40 }).notNull(),
    entityId: integer("entity_id"),
    /** Location context when the event happened at a shop counter. */
    locationId: integer("location_id"),
    /** The actor's role name at event time (denormalized — roles change). */
    actorRole: varchar("actor_role", { length: 60 }),
    /** Safe before/after snapshots — shallow, non-sensitive fields only. */
    beforeState: jsonb("before_state").$type<Record<string, unknown>>(),
    afterState: jsonb("after_state").$type<Record<string, unknown>>(),
    /** Correlation id for tracing one request across multiple audit rows. */
    requestId: varchar("request_id", { length: 64 }),
    eventSource: varchar("event_source", { length: 20 }),
    approvalId: integer("approval_id"),
    metadata: jsonb()
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("audit_log_id_business_uq").on(table.id, table.businessId),
    index("audit_log_business_created_idx").on(
      table.businessId,
      table.createdAt,
    ),
    index("audit_log_entity_idx").on(table.entityType, table.entityId),
    index("audit_log_action_idx").on(table.businessId, table.action),
    index("audit_log_actor_created_idx").on(
      table.actorUserId,
      table.createdAt,
    ),
  ],
);
