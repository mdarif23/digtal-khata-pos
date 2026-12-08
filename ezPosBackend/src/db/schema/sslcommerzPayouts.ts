import { bigint, date, foreignKey, index, integer, pgTable, serial, text, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { sales } from "./sales.js";

export type PayoutImportKind = "settlement" | "deposit";
export type SettlementLineKind = "payment" | "refund" | "fee";
export type SettlementMatch = "matched" | "reported_fee" | "missing" | "amount_mismatch" | "ambiguous" | "duplicate";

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
  depositImportId: integer("deposit_import_id"),
  depositReference: varchar("deposit_reference", { length: 120 }),
  depositPoisha: bigint("deposit_poisha", { mode: "number" }),
  depositDate: date("deposit_date"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique().on(t.id, t.businessId),
  unique().on(t.businessId, t.reference),
  unique().on(t.businessId, t.depositReference),
  foreignKey({ columns: [t.settlementImportId, t.businessId], foreignColumns: [sslcommerzPayoutImports.id, sslcommerzPayoutImports.businessId] }),
  foreignKey({ columns: [t.depositImportId, t.businessId], foreignColumns: [sslcommerzPayoutImports.id, sslcommerzPayoutImports.businessId] }),
  index("sslcommerz_payouts_list_idx").on(t.businessId, t.updatedAt.desc(), t.id.desc()),
]);

export const sslcommerzSettlementLines = pgTable("sslcommerz_settlement_lines", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  payoutId: integer("payout_id").notNull(),
  kind: varchar({ length: 12 }).$type<SettlementLineKind>().notNull(),
  reference: varchar({ length: 120 }).notNull(),
  grossPoisha: bigint("gross_poisha", { mode: "number" }).notNull(),
  feePoisha: bigint("fee_poisha", { mode: "number" }).notNull(),
  matchStatus: varchar("match_status", { length: 24 }).$type<SettlementMatch>().notNull(),
  matchKey: varchar("match_key", { length: 80 }),
  saleId: integer("sale_id"),
  localPoisha: bigint("local_poisha", { mode: "number" }),
}, (t) => [
  unique().on(t.businessId, t.matchKey),
  unique().on(t.payoutId, t.kind, t.reference),
  foreignKey({ columns: [t.payoutId, t.businessId], foreignColumns: [sslcommerzPayouts.id, sslcommerzPayouts.businessId] }),
  foreignKey({ columns: [t.saleId, t.businessId], foreignColumns: [sales.id, sales.businessId] }),
]);
