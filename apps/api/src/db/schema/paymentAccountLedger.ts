import { sql } from "drizzle-orm";
import { check, date, foreignKey, index, integer, numeric, pgTable, serial, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import { journalEntries } from "./journalEntries.js";
import { paymentAccounts } from "./paymentAccounts.js";
import { users } from "./users.js";

export const paymentMethodMappings = pgTable("payment_method_mappings", {
  businessId: integer("business_id").notNull(),
  method: varchar("method", { length: 50 }).notNull(),
  paymentAccountId: integer("payment_account_id").notNull(),
}, (table) => [
  unique("payment_method_mappings_business_method_uq").on(table.businessId, table.method),
  foreignKey({ name: "payment_method_mappings_account_fk", columns: [table.paymentAccountId, table.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
]);

export const paymentAccountChecks = pgTable("payment_account_checks", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  paymentAccountId: integer("payment_account_id").notNull(),
  kind: varchar("kind", { length: 20, enum: ["opening", "reconciliation"] }).notNull(),
  asOf: date("as_of", { mode: "string" }).notNull(),
  observedBalance: numeric("observed_balance").notNull(),
  recordedBalance: numeric("recorded_balance").notNull(),
  evidenceType: varchar("evidence_type", { length: 20, enum: ["cash_count", "statement"] }).notNull(),
  evidenceReference: varchar("evidence_reference", { length: 255 }).notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("payment_account_checks_account_idx").on(table.businessId, table.paymentAccountId, table.asOf, table.id),
  foreignKey({ name: "payment_account_checks_account_fk", columns: [table.paymentAccountId, table.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
]);

// This record identifies the requested movement. Its journal supplies both balances.
export const paymentAccountTransfers = pgTable("payment_account_transfers", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  requestId: uuid("request_id").notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  fromAccountId: integer("from_account_id").notNull(),
  toAccountId: integer("to_account_id").notNull(),
  journalEntryId: integer("journal_entry_id"),
}, (table) => [
  unique("payment_account_transfers_request_uq").on(table.businessId, table.requestId),
  unique("payment_account_transfers_journal_uq").on(table.journalEntryId),
  check("payment_account_transfers_distinct_ck", sql`${table.fromAccountId} <> ${table.toAccountId}`),
  foreignKey({ name: "payment_account_transfers_from_fk", columns: [table.fromAccountId, table.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
  foreignKey({ name: "payment_account_transfers_to_fk", columns: [table.toAccountId, table.businessId], foreignColumns: [paymentAccounts.id, paymentAccounts.businessId] }),
  foreignKey({ name: "payment_account_transfers_journal_fk", columns: [table.journalEntryId, table.businessId], foreignColumns: [journalEntries.id, journalEntries.businessId] }),
]);
