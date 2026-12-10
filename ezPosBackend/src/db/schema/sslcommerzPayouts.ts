import { sql } from "drizzle-orm";
import { bigint, boolean, check, date, foreignKey, index, integer, jsonb, pgTable, serial, text, timestamp, unique, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { journalEntries } from "./journalEntries.js";
import { notifications } from "./notifications.js";
import { paymentAccounts } from "./paymentAccounts.js";
import { sales } from "./sales.js";
import { users } from "./users.js";

export type PayoutImportKind = "settlement" | "deposit";
export type PayoutProvider = "sslcommerz" | "steadfast";
export const SSL_SETTLEMENT_EVENTS = ["adjustment_debit", "adjustment_credit", "chargeback", "chargeback_reversal", "balance_offset"] as const;
export const SSL_SETTLEMENT_KINDS = ["payment", "refund", "fee", ...SSL_SETTLEMENT_EVENTS] as const;
export const SSL_ADJUSTMENT_ACCOUNT = "1049-SSL";
export const SSL_CHARGEBACK_ACCOUNT = "5081-SSL";
export const SSL_SETTLEMENT_PAYABLE_ACCOUNT = "2085-SSL";
export const STEADFAST_SETTLEMENT_PAYABLE_ACCOUNT = "2085-SFC";
export const STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT = "2086-SFC";
export type NonBankDisposition = "zero_net" | "carry_forward";
export type SettlementLineKind = typeof SSL_SETTLEMENT_KINDS[number] | "return_fee";
export type SettlementMatch = "matched" | "reported_fee" | "reported_adjustment" | "missing" | "amount_mismatch" | "ambiguous" | "duplicate" | "order_not_delivered" | "already_collected" | "unverified_collection";
export interface SteadfastManualCollection {
  paymentId: number;
  journalId: number;
  entryDate: string;
  grossPoisha: number;
  credits: { accountId: number; locationId: number | null; poisha: number }[];
}

export const sslcommerzPayoutImports = pgTable("sslcommerz_payout_imports", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  provider: varchar({ length: 16 }).$type<PayoutProvider>().notNull().default("sslcommerz"),
  kind: varchar({ length: 12 }).$type<PayoutImportKind>().notNull(),
  filename: varchar({ length: 200 }).notNull(),
  fingerprint: varchar({ length: 64 }).notNull(),
  csvText: text("csv_text").notNull(),
  importedBy: integer("imported_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique().on(t.id, t.businessId),
  unique().on(t.businessId, t.provider, t.kind, t.fingerprint),
  check("payout_imports_provider_check", sql`${t.provider} in ('sslcommerz', 'steadfast')`),
]);

export const sslcommerzPayouts = pgTable("sslcommerz_payouts", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  provider: varchar({ length: 16 }).$type<PayoutProvider>().notNull().default("sslcommerz"),
  reference: varchar({ length: 120 }).notNull(),
  settlementImportId: integer("settlement_import_id"),
  settlementFingerprint: varchar("settlement_fingerprint", { length: 64 }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvedBy: integer("approved_by").references(() => users.id),
  postedJournalId: integer("posted_journal_id"),
  postedBankAccountId: integer("posted_bank_account_id"),
  nonBankDisposition: varchar("non_bank_disposition", { length: 16 }).$type<NonBankDisposition>(),
  settlementDate: date("settlement_date"),
  expectedDepositDate: date("expected_deposit_date"),
  expectedDepositEvidence: varchar("expected_deposit_evidence", { length: 500 }),
  carryForwardReference: varchar("carry_forward_reference", { length: 120 }),
  carriedPoisha: bigint("carried_poisha", { mode: "number" }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique().on(t.id, t.businessId),
  unique().on(t.businessId, t.provider, t.reference),
  check("payouts_provider_check", sql`${t.provider} in ('sslcommerz', 'steadfast')`),
  check("payouts_expected_deposit_pair_ck", sql`(${t.expectedDepositDate} IS NULL) = (${t.expectedDepositEvidence} IS NULL)`),
  unique("sslcommerz_payouts_journal_uq").on(t.postedJournalId),
  check("sslcommerz_payouts_approval_pair", sql`(${t.approvedAt} is null) = (${t.approvedBy} is null)`),
  check("sslcommerz_payouts_disposition_check", sql`(${t.nonBankDisposition} IS NULL AND ${t.settlementDate} IS NULL AND ${t.carryForwardReference} IS NULL)
    OR (${t.nonBankDisposition} IS NOT NULL AND ${t.nonBankDisposition} IN ('zero_net', 'carry_forward') AND ${t.settlementDate} IS NOT NULL
      AND ${t.approvedAt} IS NOT NULL AND (${t.carryForwardReference} IS NOT NULL) = (${t.nonBankDisposition} = 'carry_forward'))`),
  check("sslcommerz_payouts_completion_check", sql`CASE WHEN ${t.completedAt} IS NULL THEN ${t.postedJournalId} IS NULL AND ${t.postedBankAccountId} IS NULL AND ${t.carriedPoisha} IS NULL
    ELSE ${t.approvedAt} IS NOT NULL AND CASE coalesce(${t.nonBankDisposition}, 'bank')
      WHEN 'bank' THEN ${t.postedJournalId} IS NOT NULL AND ${t.postedBankAccountId} IS NOT NULL AND ${t.carriedPoisha} IS NULL
      WHEN 'carry_forward' THEN ${t.postedJournalId} IS NOT NULL AND ${t.postedBankAccountId} IS NULL AND ${t.carriedPoisha} IS NOT NULL AND ${t.carriedPoisha} > 0
      ELSE ${t.postedBankAccountId} IS NULL AND ${t.carriedPoisha} IS NULL END END`),
  foreignKey({ name: "sslcommerz_payouts_journal_business_fk", columns: [t.postedJournalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ name: "sslcommerz_payouts_bank_business_fk", columns: [t.postedBankAccountId, t.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
  foreignKey({ columns: [t.settlementImportId, t.businessId], foreignColumns: [sslcommerzPayoutImports.id, sslcommerzPayoutImports.businessId] }),
  index("sslcommerz_payouts_list_idx").on(t.businessId, t.provider, t.updatedAt.desc(), t.id.desc()),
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
  check("sslcommerz_payout_deposits_amount_poisha_check", sql`${t.amountPoisha} <> 0`),
  check("sslcommerz_payout_deposits_check", sql`(${t.journalId} is null) = (${t.bankAccountId} is null)`),
  foreignKey({ columns: [t.payoutId, t.businessId], foreignColumns: [sslcommerzPayouts.id, sslcommerzPayouts.businessId] }),
  foreignKey({ columns: [t.importId, t.businessId], foreignColumns: [sslcommerzPayoutImports.id, sslcommerzPayoutImports.businessId] }),
  foreignKey({ columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
  foreignKey({ columns: [t.bankAccountId, t.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
  index("sslcommerz_payout_deposits_payout_idx").on(t.payoutId),
]);

export interface SteadfastReversalResult {
  journals: { originalJournalId: number; reversalJournalId: number; entryNo: string }[];
  archivedPayments: unknown[];
  restoredOrders: {
    saleId: number; restoredDuePoisha: number; manualPaymentIds: number[]; shippingCostPoisha: number;
    returnShippingCostPoisha?: number; unexpectedCodPoisha?: number;
  }[];
}

export const steadfastPayoutReversals = pgTable("steadfast_payout_reversals", {
  payoutId: integer("payout_id").primaryKey(),
  businessId: integer("business_id").notNull(),
  entryDate: date("entry_date").notNull(),
  reason: text().notNull(),
  evidenceHash: varchar("evidence_hash", { length: 64 }).notNull(),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
  approvedBy: integer("approved_by").notNull().references(() => users.id),
  postedAt: timestamp("posted_at", { withTimezone: true }),
  postedBy: integer("posted_by").references(() => users.id),
  result: jsonb().$type<SteadfastReversalResult>(),
}, (t) => [
  foreignKey({ columns: [t.payoutId, t.businessId], foreignColumns: [sslcommerzPayouts.id, sslcommerzPayouts.businessId],
    name: "steadfast_payout_reversals_payout_fk" }),
  check("steadfast_payout_reversals_posting_check", sql`(${t.postedAt} IS NULL AND ${t.postedBy} IS NULL AND ${t.result} IS NULL)
    OR (${t.postedAt} IS NOT NULL AND ${t.postedBy} IS NOT NULL AND ${t.result} IS NOT NULL)`),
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
  steadfastManualCollections: jsonb("steadfast_manual_collections").$type<SteadfastManualCollection[]>(),
  steadfastShippingCostBeforePoisha: bigint("steadfast_shipping_cost_before_poisha", { mode: "number" }),
  steadfastUnexpectedCod: boolean("steadfast_unexpected_cod").default(false).notNull(),
}, (t) => [
  unique().on(t.businessId, t.matchKey),
  unique("settlement_lines_id_business_uq").on(t.id, t.businessId),
  unique().on(t.payoutId, t.kind, t.reference),
  uniqueIndex("sslcommerz_settlement_lines_provider_event_uq").on(t.businessId, t.kind, t.reference)
    .where(sql`${t.kind} IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal', 'balance_offset')`),
  index("sslcommerz_settlement_lines_related_payment_idx").on(t.businessId, t.relatedPaymentKey).where(sql`${t.relatedPaymentKey} IS NOT NULL`),
  index("sslcommerz_settlement_lines_chargeback_reversal_idx").on(t.businessId, t.relatedReference).where(sql`${t.kind} = 'chargeback_reversal'`),
  index("sslcommerz_settlement_lines_balance_offset_idx").on(t.businessId, t.relatedReference).where(sql`${t.kind} = 'balance_offset'`),
  check("sslcommerz_settlement_lines_event_details_check", sql`(${t.kind} NOT IN ('chargeback', 'chargeback_reversal', 'balance_offset') OR ${t.relatedReference} IS NOT NULL)
    AND (${t.kind} NOT IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal', 'balance_offset') OR ${t.grossPoisha} > 0)`),
  check("steadfast_return_fee_details_check", sql`${t.kind} <> 'return_fee' OR (${t.grossPoisha} = 0 AND ${t.feePoisha} > 0 AND ${t.relatedReference} IS NOT NULL)`),
  foreignKey({ columns: [t.payoutId, t.businessId], foreignColumns: [sslcommerzPayouts.id, sslcommerzPayouts.businessId] }),
  foreignKey({ columns: [t.saleId, t.businessId], foreignColumns: [sales.id, sales.businessId] }),
]);

export const steadfastCodRefunds = pgTable("steadfast_cod_refunds", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  lineId: integer("line_id").notNull(),
  businessId: integer("business_id").notNull(),
  amountPoisha: bigint("amount_poisha", { mode: "number" }).notNull(),
  method: varchar({ length: 10 }).$type<"cash" | "bank">().notNull(),
  bankAccountId: integer("bank_account_id"),
  reason: text().notNull(),
  approvedBy: integer("approved_by").notNull().references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
  claimedBy: integer("claimed_by").references(() => users.id),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  postedAt: timestamp("posted_at", { withTimezone: true }),
  journalId: integer("journal_id"),
  bankReference: varchar("bank_reference", { length: 120 }),
  reversedPoisha: bigint("reversed_poisha", { mode: "number" }).notNull().default(0),
  reversalPostedAt: timestamp("reversal_posted_at", { withTimezone: true }),
}, (t) => [
  foreignKey({ columns: [t.lineId, t.businessId], foreignColumns: [sslcommerzSettlementLines.id, sslcommerzSettlementLines.businessId], name: "steadfast_cod_refund_line_fk" }),
  foreignKey({ columns: [t.bankAccountId, t.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId], name: "steadfast_cod_refund_account_fk" }),
  foreignKey({ columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId], name: "steadfast_cod_refund_journal_fk" }),
  unique("steadfast_cod_refunds_id_business_uq").on(t.id, t.businessId),
  unique("steadfast_cod_refund_bank_reference_uq").on(t.businessId, t.bankAccountId, t.bankReference),
  index("steadfast_cod_refund_line_idx").on(t.lineId),
  uniqueIndex("steadfast_cod_refund_pending_line_uq").on(t.lineId).where(sql`${t.postedAt} IS NULL`),
  check("steadfast_cod_refunds_amount_poisha_check", sql`${t.amountPoisha} > 0`),
  check("steadfast_cod_refund_method_check", sql`
    (${t.method} = 'cash' AND ${t.bankAccountId} IS NULL AND ${t.bankReference} IS NULL)
    OR (${t.method} = 'bank' AND ${t.bankAccountId} IS NOT NULL AND (${t.postedAt} IS NULL OR ${t.bankReference} IS NOT NULL))
  `),
  check("steadfast_cod_refund_claim_check", sql`(${t.claimedBy} IS NULL) = (${t.claimedAt} IS NULL)`),
  check("steadfast_cod_refund_post_check", sql`
    (${t.postedAt} IS NULL AND ${t.journalId} IS NULL AND ${t.bankReference} IS NULL)
    OR (${t.postedAt} IS NOT NULL AND ${t.journalId} IS NOT NULL AND ${t.claimedBy} IS NOT NULL)
  `),
  check("steadfast_cod_refund_reversed_amount_check", sql`
    ${t.reversedPoisha} BETWEEN 0 AND ${t.amountPoisha}
    AND (${t.reversedPoisha} = ${t.amountPoisha}) = (${t.reversalPostedAt} IS NOT NULL)
    AND (${t.reversedPoisha} = 0 OR ${t.postedAt} IS NOT NULL)
  `),
]);

export const steadfastCodRefundRecoveries = pgTable("steadfast_cod_refund_recoveries", {
  id: integer().primaryKey().generatedByDefaultAsIdentity(),
  businessId: integer("business_id").notNull(),
  refundId: integer("refund_id").notNull(),
  amountPoisha: bigint("amount_poisha", { mode: "number" }).notNull(),
  accountId: integer("account_id"),
  recoveryReference: varchar("recovery_reference", { length: 120 }),
  entryDate: date("entry_date").notNull(),
  reason: text().notNull(),
  approvedBy: integer("approved_by").notNull().references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
  reopenedAt: timestamp("reopened_at", { withTimezone: true }),
  postedBy: integer("posted_by").references(() => users.id),
  postedAt: timestamp("posted_at", { withTimezone: true }),
  journalId: integer("journal_id"),
}, (t) => [
  foreignKey({ columns: [t.refundId, t.businessId], foreignColumns: [steadfastCodRefunds.id, steadfastCodRefunds.businessId], name: "steadfast_cod_recovery_refund_fk" }),
  foreignKey({ columns: [t.journalId, t.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId], name: "steadfast_cod_recovery_journal_fk" }),
  check("steadfast_cod_refund_recoveries_amount_poisha_check", sql`${t.amountPoisha} > 0`),
  check("steadfast_cod_recovery_reference_check", sql`(${t.accountId} IS NULL) = (${t.recoveryReference} IS NULL)`),
  check("steadfast_cod_recovery_post_check", sql`
    (${t.postedAt} IS NULL AND ${t.journalId} IS NULL AND ${t.postedBy} IS NULL)
    OR (${t.postedAt} IS NOT NULL AND ${t.journalId} IS NOT NULL AND ${t.postedBy} IS NOT NULL AND ${t.reopenedAt} IS NULL)
  `),
  index("steadfast_cod_recovery_refund_idx").on(t.refundId),
  uniqueIndex("steadfast_cod_recovery_pending_uq").on(t.refundId).where(sql`${t.postedAt} IS NULL AND ${t.reopenedAt} IS NULL`),
  uniqueIndex("steadfast_cod_recovery_reference_uq").on(t.businessId, t.accountId, t.recoveryReference)
    .where(sql`${t.reopenedAt} IS NULL AND ${t.recoveryReference} IS NOT NULL`),
]);

export const steadfastCodRefundFollowUps = pgTable("steadfast_cod_refund_follow_ups", {
  lineId: integer("line_id").primaryKey(),
  businessId: integer("business_id").notNull(),
  assigneeUserId: integer("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
  nextFollowUpDate: date("next_follow_up_date"),
  reminderNotificationId: integer("reminder_notification_id").references(() => notifications.id, { onDelete: "set null" }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  version: integer().notNull(),
}, (t) => [
  unique("steadfast_cod_follow_up_id_business_uq").on(t.lineId, t.businessId),
  foreignKey({ columns: [t.lineId, t.businessId], foreignColumns: [sslcommerzSettlementLines.id, sslcommerzSettlementLines.businessId], name: "steadfast_cod_follow_up_line_fk" }),
  check("steadfast_cod_refund_follow_ups_version_check", sql`${t.version} > 0`),
  check("steadfast_cod_follow_up_completed_schedule_check",
    sql`${t.completedAt} IS NULL OR (${t.nextFollowUpDate} IS NULL AND ${t.reminderNotificationId} IS NULL)`),
  uniqueIndex("steadfast_cod_follow_up_reminder_uq").on(t.reminderNotificationId),
  index("steadfast_cod_follow_up_reminder_due_idx").on(t.nextFollowUpDate, t.lineId)
    .where(sql`${t.reminderNotificationId} IS NULL AND ${t.assigneeUserId} IS NOT NULL AND ${t.nextFollowUpDate} IS NOT NULL`),
]);

export const steadfastCodRefundFollowUpNotes = pgTable("steadfast_cod_refund_follow_up_notes", {
  id: serial().primaryKey(),
  lineId: integer("line_id").notNull(),
  businessId: integer("business_id").notNull(),
  authorUserId: integer("author_user_id").references(() => users.id, { onDelete: "set null" }),
  note: varchar({ length: 2000 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ columns: [t.lineId, t.businessId], foreignColumns: [steadfastCodRefundFollowUps.lineId, steadfastCodRefundFollowUps.businessId], name: "steadfast_cod_follow_up_note_line_fk" }),
  check("steadfast_cod_refund_follow_up_notes_note_check", sql`length(trim(${t.note})) > 0`),
  index("steadfast_cod_follow_up_notes_idx").on(t.businessId, t.lineId, t.id.desc()),
]);
