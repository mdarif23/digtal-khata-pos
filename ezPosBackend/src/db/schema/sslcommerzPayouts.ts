import { sql } from "drizzle-orm";
import { bigint, check, date, foreignKey, index, integer, pgTable, serial, text, timestamp, unique, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { journalEntries } from "./journalEntries.js";
import { paymentAccounts } from "./paymentAccounts.js";
import { sales } from "./sales.js";
import { users } from "./users.js";

export type PayoutImportKind = "settlement" | "deposit";
export const SSL_SETTLEMENT_EVENTS = ["adjustment_debit", "adjustment_credit", "chargeback", "chargeback_reversal"] as const;
export const SSL_SETTLEMENT_KINDS = ["payment", "refund", "fee", ...SSL_SETTLEMENT_EVENTS] as const;
export const SSL_ADJUSTMENT_ACCOUNT = "1049-SSL";
export const SSL_CHARGEBACK_ACCOUNT = "5081-SSL";
export type SettlementLineKind = typeof SSL_SETTLEMENT_KINDS[number];
export type SettlementMatch = "matched" | "reported_fee" | "reported_adjustment" | "missing" | "amount_mismatch" | "ambiguous" | "duplicate";

export const sslcommerzPayoutImports = pgTable("sslcommerz_payout_imports", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  kind: varchar({ length: 12 }).$type<PayoutImportKind>().notNull(),
  filename: varchar({ length: 200 }).notNull(),
  fingerprint: varchar({ length: 64 }).notNull(),
  csvText: text("csv_text").notNull(),
  importedBy: integer("imported_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique().on(t.id, t.businessId),
  unique().on(t.businessId, t.kind, t.fingerprint),
]);

export const sslcommerzPayouts = pgTable("sslcommerz_payouts", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  reference: varchar({ length: 120 }).notNull(),
  settlementImportId: integer("settlement_import_id"),
  settlementFingerprint: varchar("settlement_fingerprint", { length: 64 }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvedBy: integer("approved_by").references(() => users.id),
  postedJournalId: integer("posted_journal_id"),
  postedBankAccountId: integer("posted_bank_account_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique().on(t.id, t.businessId),
  unique().on(t.businessId, t.reference),
  unique("sslcommerz_payouts_journal_uq").on(t.postedJournalId),
  check("sslcommerz_payouts_approval_pair", sql`(${t.approvedAt} is null) = (${t.approvedBy} is null)`),
  check("sslcommerz_payouts_posting_pair", sql`(${t.postedJournalId} is null) = (${t.postedBankAccountId} is null)
    and (${t.postedJournalId} is null or ${t.approvedAt} is not null)`),
  foreignKey({ name: "sslcommerz_payouts_journal_business_fk", columns: [t.postedJournalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ name: "sslcommerz_payouts_bank_business_fk", columns: [t.postedBankAccountId, t.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
  foreignKey({ columns: [t.settlementImportId, t.businessId], foreignColumns: [sslcommerzPayoutImports.id, sslcommerzPayoutImports.businessId] }),
  index("sslcommerz_payouts_list_idx").on(t.businessId, t.updatedAt.desc(), t.id.desc()),
]);

export const sslcommerzPayoutDeposits = pgTable("sslcommerz_payout_deposits", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  payoutId: integer("payout_id").notNull(),
  importId: integer("import_id").notNull(),
  reference: varchar({ length: 120 }).notNull(),
  amountPoisha: bigint("amount_poisha", { mode: "number" }).notNull(),
  depositDate: date("deposit_date").notNull(),
  journalId: integer("journal_id"),
  bankAccountId: integer("bank_account_id"),
}, (t) => [
  unique().on(t.businessId, t.reference),
  unique().on(t.journalId),
  check("sslcommerz_payout_deposits_amount_poisha_check", sql`${t.amountPoisha} > 0`),
  check("sslcommerz_payout_deposits_check", sql`(${t.journalId} is null) = (${t.bankAccountId} is null)`),
  foreignKey({ columns: [t.payoutId, t.businessId], foreignColumns: [sslcommerzPayouts.id, sslcommerzPayouts.businessId] }),
  foreignKey({ columns: [t.importId, t.businessId], foreignColumns: [sslcommerzPayoutImports.id, sslcommerzPayoutImports.businessId] }),
  foreignKey({ columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ columns: [t.bankAccountId, t.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
  index("sslcommerz_payout_deposits_payout_idx").on(t.payoutId),
]);

export const sslcommerzSettlementLines = pgTable("sslcommerz_settlement_lines", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  payoutId: integer("payout_id").notNull(),
  kind: varchar({ length: 24 }).$type<SettlementLineKind>().notNull(),
  reference: varchar({ length: 120 }).notNull(),
  grossPoisha: bigint("gross_poisha", { mode: "number" }).notNull(),
  feePoisha: bigint("fee_poisha", { mode: "number" }).notNull(),
  matchStatus: varchar("match_status", { length: 24 }).$type<SettlementMatch>().notNull(),
  matchKey: varchar("match_key", { length: 80 }),
  relatedReference: varchar("related_reference", { length: 120 }),
  relatedPaymentKey: varchar("related_payment_key", { length: 80 }),
  saleId: integer("sale_id"),
  localPoisha: bigint("local_poisha", { mode: "number" }),
}, (t) => [
  unique().on(t.businessId, t.matchKey),
  unique().on(t.payoutId, t.kind, t.reference),
  uniqueIndex("sslcommerz_settlement_lines_provider_event_uq").on(t.businessId, t.kind, t.reference)
    .where(sql`${t.kind} IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal')`),
  index("sslcommerz_settlement_lines_related_payment_idx").on(t.businessId, t.relatedPaymentKey).where(sql`${t.relatedPaymentKey} IS NOT NULL`),
  index("sslcommerz_settlement_lines_chargeback_reversal_idx").on(t.businessId, t.relatedReference).where(sql`${t.kind} = 'chargeback_reversal'`),
  check("sslcommerz_settlement_lines_event_details_check", sql`(${t.kind} NOT IN ('chargeback', 'chargeback_reversal') OR ${t.relatedReference} IS NOT NULL)
    AND (${t.kind} NOT IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal') OR ${t.grossPoisha} > 0)`),
  foreignKey({ columns: [t.payoutId, t.businessId], foreignColumns: [sslcommerzPayouts.id, sslcommerzPayouts.businessId] }),
  foreignKey({ columns: [t.saleId, t.businessId], foreignColumns: [sales.id, sales.businessId] }),
]);
