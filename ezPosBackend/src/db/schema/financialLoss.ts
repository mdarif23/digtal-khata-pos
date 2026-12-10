import { sql } from "drizzle-orm";
import { check, date, foreignKey, index, integer, jsonb, numeric, pgTable, serial, text, timestamp, unique, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { journalEntries } from "./journalEntries.js";
import { locations } from "./locations.js";
import { managerApprovals } from "./managerApproval.js";
import { purchaseItems } from "./purchaseItems.js";
import { paymentMethodEnum, purchasePayments } from "./purchasePayments.js";
import { purchases } from "./purchases.js";
import { sales } from "./sales.js";
import { suppliers } from "./suppliers.js";
import { users } from "./users.js";

const money = (name: string) => numeric(name, { precision: 12, scale: 2, mode: "number" }).notNull();
const eventColumns = () => ({
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  requestId: uuid("request_id").notNull(),
  payloadHash: varchar("payload_hash", { length: 64 }).notNull(),
  amount: money("amount"),
  actorId: integer("actor_id").notNull().references(() => users.id),
  approvalId: integer("approval_id").references(() => managerApprovals.id),
  journalId: integer("journal_id"),
  reversalJournalId: integer("reversal_journal_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const supplierAdvances = pgTable("supplier_advances", {
  ...eventColumns(),
  supplierId: integer("supplier_id").notNull(),
  locationId: integer("location_id").notNull(),
  method: paymentMethodEnum().notNull(),
  currency: varchar({ length: 3 }),
  externalReference: varchar("external_reference", { length: 120 }),
  reason: text().notNull(),
}, (t) => [
  unique("supplier_advances_scoped_uq").on(t.id, t.businessId),
  unique("supplier_advances_request_uq").on(t.businessId, t.requestId),
  uniqueIndex("supplier_advances_external_reference_uq").on(t.businessId, t.method, sql`lower(btrim(${t.externalReference}))`)
    .where(sql`${t.externalReference} is not null`),
  index("supplier_advances_supplier_idx").on(t.businessId, t.supplierId, t.id),
  check("supplier_advances_amount_check", sql`${t.amount} > 0`),
  foreignKey({ name: "supplier_advances_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_advances_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "supplier_advances_journal_fk", columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ name: "supplier_advances_reversal_fk", columns: [t.reversalJournalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
]);

export const supplierAdvanceAllocations = pgTable("supplier_advance_allocations", {
  ...eventColumns(),
  advanceId: integer("advance_id").notNull(),
  purchaseId: integer("purchase_id").notNull(),
  purchasePaymentId: integer("purchase_payment_id").notNull().unique(),
}, (t) => [
  unique("supplier_advance_allocations_scoped_uq").on(t.id, t.businessId),
  unique("supplier_advance_allocations_request_uq").on(t.businessId, t.requestId),
  index("supplier_advance_allocations_advance_idx").on(t.businessId, t.advanceId, t.id),
  check("supplier_advance_allocations_amount_check", sql`${t.amount} > 0`),
  foreignKey({ name: "supplier_advance_allocations_advance_fk", columns: [t.advanceId, t.businessId], foreignColumns: [supplierAdvances.id, supplierAdvances.businessId] }),
  foreignKey({ name: "supplier_advance_allocations_purchase_fk", columns: [t.purchaseId, t.businessId], foreignColumns: [purchases.id, purchases.businessId] }),
  foreignKey({ name: "supplier_advance_allocations_payment_fk", columns: [t.purchasePaymentId, t.businessId], foreignColumns: [purchasePayments.id, purchasePayments.businessId] }),
  foreignKey({ name: "supplier_advance_allocations_journal_fk", columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ name: "supplier_advance_allocations_reversal_fk", columns: [t.reversalJournalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
]);

export const receivableWriteOffs = pgTable("receivable_write_offs", {
  ...eventColumns(),
  saleId: integer("sale_id").notNull(),
  reason: text().notNull(),
}, (t) => [
  unique("receivable_write_offs_scoped_uq").on(t.id, t.businessId),
  unique("receivable_write_offs_request_uq").on(t.businessId, t.requestId),
  index("receivable_write_offs_sale_idx").on(t.businessId, t.saleId, t.id),
  check("receivable_write_offs_amount_check", sql`${t.amount} > 0`),
  foreignKey({ name: "receivable_write_offs_sale_fk", columns: [t.saleId, t.businessId], foreignColumns: [sales.id, sales.businessId] }),
  foreignKey({ name: "receivable_write_offs_journal_fk", columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ name: "receivable_write_offs_reversal_fk", columns: [t.reversalJournalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
]);

export interface InvoiceMatchEvidence {
  issues: { code: string; expected: number; actual: number; tolerance: number; purchaseItemId?: number }[];
  expectedTotal: number;
  verifiedTotal: number;
  invoicedTotal: number;
}

export const supplierInvoices = pgTable("supplier_invoices", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  supplierId: integer("supplier_id").notNull(),
  purchaseId: integer("purchase_id").notNull(),
  invoiceNumber: varchar("invoice_number", { length: 120 }).notNull(),
  invoiceDate: date("invoice_date").notNull(),
  dueDate: date("due_date"),
  dueDateEvidence: varchar("due_date_evidence", { length: 500 }),
  orderDiscount: money("order_discount"),
  orderTax: money("order_tax"),
  freight: money("freight"),
  invoicedTotal: money("invoiced_total"),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  reviewedBy: integer("reviewed_by").references(() => users.id),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewReason: text("review_reason"),
  reviewApprovalId: integer("review_approval_id").references(() => managerApprovals.id),
  matchSnapshot: jsonb("match_snapshot").$type<InvoiceMatchEvidence>(),
  voidedAt: timestamp("voided_at", { withTimezone: true }),
  voidedBy: integer("voided_by").references(() => users.id),
  voidReason: text("void_reason"),
}, (t) => [
  unique("supplier_invoices_scoped_uq").on(t.id, t.businessId),
  uniqueIndex("supplier_invoices_number_uq").on(t.businessId, t.supplierId, sql`lower(btrim(${t.invoiceNumber}))`)
    .where(sql`${t.voidedAt} is null`),
  index("supplier_invoices_purchase_idx").on(t.businessId, t.purchaseId, t.id),
  foreignKey({ name: "supplier_invoices_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_invoices_purchase_fk", columns: [t.purchaseId, t.businessId], foreignColumns: [purchases.id, purchases.businessId] }),
  check("supplier_invoices_order_discount_check", sql`${t.orderDiscount} >= 0`),
  check("supplier_invoices_order_tax_check", sql`${t.orderTax} >= 0`),
  check("supplier_invoices_freight_check", sql`${t.freight} >= 0`),
  check("supplier_invoices_invoiced_total_check", sql`${t.invoicedTotal} >= 0`),
  check("supplier_invoices_due_date_check", sql`(${t.dueDate} IS NULL AND ${t.dueDateEvidence} IS NULL)
    OR (${t.dueDate} IS NOT NULL AND ${t.dueDate} >= ${t.invoiceDate} AND ${t.dueDateEvidence} IS NOT NULL)`),
]);

export const supplierInvoiceLines = pgTable("supplier_invoice_lines", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  invoiceId: integer("invoice_id").notNull(),
  purchaseItemId: integer("purchase_item_id").notNull(),
  quantity: numeric("quantity", { precision: 12, scale: 3, mode: "number" }).notNull(),
  unitPrice: numeric("unit_price", { precision: 14, scale: 6, mode: "number" }).notNull(),
  discount: money("discount"),
  tax: money("tax"),
}, (t) => [
  unique("supplier_invoice_lines_item_uq").on(t.invoiceId, t.purchaseItemId),
  foreignKey({ name: "supplier_invoice_lines_invoice_fk", columns: [t.invoiceId, t.businessId], foreignColumns: [supplierInvoices.id, supplierInvoices.businessId] }),
  foreignKey({ name: "supplier_invoice_lines_item_fk", columns: [t.purchaseItemId, t.businessId], foreignColumns: [purchaseItems.id, purchaseItems.businessId] }),
  check("supplier_invoice_lines_quantity_check", sql`${t.quantity} > 0`),
  check("supplier_invoice_lines_unit_price_check", sql`${t.unitPrice} >= 0`),
  check("supplier_invoice_lines_discount_check", sql`${t.discount} >= 0`),
  check("supplier_invoice_lines_tax_check", sql`${t.tax} >= 0`),
]);
