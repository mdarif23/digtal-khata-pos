import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, pgTable, serial, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import { auditLog } from "./auditLog.js";
import { businesses } from "./businesses.js";

export const lossPreventionOutbox = pgTable("loss_prevention_outbox", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  auditEventId: integer("audit_event_id").notNull(),
  status: varchar({ length: 12 }).$type<"pending" | "processing" | "completed" | "failed">().default("pending").notNull(),
  attemptCount: integer("attempt_count").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
  leaseToken: uuid("lease_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (row) => [
  unique("loss_prevention_outbox_event_uq").on(row.businessId, row.auditEventId),
  foreignKey({
    columns: [row.auditEventId, row.businessId],
    foreignColumns: [auditLog.id, auditLog.businessId],
    name: "loss_prevention_outbox_audit_fk",
  }).onDelete("cascade"),
  index("loss_prevention_outbox_due_idx").on(row.businessId, row.nextAttemptAt, row.id)
    .where(sql`${row.status} = 'pending'`),
  index("loss_prevention_outbox_lease_idx").on(row.businessId, row.leaseUntil, row.id)
    .where(sql`${row.status} = 'processing'`),
  check("loss_prevention_outbox_status_check", sql`${row.status} in ('pending', 'processing', 'completed', 'failed')`),
  check("loss_prevention_outbox_attempt_count_check", sql`${row.attemptCount} >= 0`),
  check("loss_prevention_outbox_lease_check", sql`
    (${row.status} = 'processing' AND num_nonnulls(${row.leaseToken}, ${row.leaseUntil}) = 2)
      OR (${row.status} <> 'processing' AND num_nonnulls(${row.leaseToken}, ${row.leaseUntil}) = 0)
  `),
]);
