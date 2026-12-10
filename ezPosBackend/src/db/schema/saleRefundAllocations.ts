import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, numeric, pgTable, serial, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { saleRefunds } from "./saleRefunds.js";
import { salePayments } from "./salePayments.js";
import { salePaymentIntents } from "./salePaymentIntents.js";

export type RefundAllocationKind = "receivable" | "cash" | "electronic" | "store_credit" | "loyalty" | "gift_card" | "exchange_credit";
export type RefundAllocationStatus = "completed" | "pending" | "submitting" | "submitted" | "needs_review";

export const saleRefundAllocations = pgTable("sale_refund_allocations", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  refundId: integer("refund_id").notNull(),
  sequence: integer().notNull(),
  kind: varchar({ length: 20 }).$type<RefundAllocationKind>().notNull(),
  amount: numeric({ precision: 14, scale: 2, mode: "number" }).notNull(),
  sourcePaymentId: integer("source_payment_id"),
  paymentIntentId: integer("payment_intent_id"),
  status: varchar({ length: 20 }).$type<RefundAllocationStatus>().notNull(),
  providerRefundId: varchar("provider_refund_id", { length: 120 }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({
    name: "sale_refund_allocations_refund_fk",
    columns: [t.refundId, t.businessId],
    foreignColumns: [saleRefunds.id, saleRefunds.businessId],
  }).onDelete("cascade"),
  foreignKey({
    name: "sale_refund_allocations_payment_fk",
    columns: [t.sourcePaymentId, t.businessId],
    foreignColumns: [salePayments.id, salePayments.businessId],
  }),
  foreignKey({
    name: "sale_refund_allocations_intent_fk",
    columns: [t.paymentIntentId, t.businessId],
    foreignColumns: [salePaymentIntents.id, salePaymentIntents.businessId],
  }),
  unique("sale_refund_allocations_refund_sequence_uq").on(t.refundId, t.sequence),
  index("sale_refund_allocations_source_idx").on(t.businessId, t.sourcePaymentId),
  index("sale_refund_allocations_intent_idx").on(t.businessId, t.paymentIntentId),
  index("sale_refund_allocations_work_idx").on(t.status, t.updatedAt, t.id),
  check("sale_refund_allocations_amount_check", sql`${t.amount} > 0`),
  check("sale_refund_allocations_kind_check", sql`${t.kind} in ('receivable','cash','electronic','store_credit','loyalty','gift_card','exchange_credit')`),
  check("sale_refund_allocations_status_check", sql`
    (${t.kind} = 'electronic' AND ${t.paymentIntentId} IS NOT NULL AND ${t.status} IN ('completed','pending','submitting','submitted','needs_review'))
    OR (${t.kind} <> 'electronic' AND ${t.paymentIntentId} IS NULL AND ${t.status} = 'completed')
  `),
]);
