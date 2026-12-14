import { sql } from "drizzle-orm";
import { check, foreignKey, integer, jsonb, pgTable, primaryKey, timestamp, varchar } from "drizzle-orm/pg-core";
import type { FinancingInstallment } from "../../modules/finance/finance.financing.calculations.js";
import { businesses } from "./businesses.js";
import { businessLoans } from "./financeAssetsLoans.js";

export const loanFinancingSchedules = pgTable("loan_financing_schedules", {
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  loanId: integer("loan_id").notNull(),
  revision: integer().notNull(),
  reference: varchar({ length: 120 }).notNull(),
  installments: jsonb().$type<FinancingInstallment[]>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.businessId, table.loanId] }),
  foreignKey({ columns: [table.loanId, table.businessId], foreignColumns: [businessLoans.id, businessLoans.businessId] }).onDelete("cascade"),
  check("loan_financing_schedules_revision_check", sql`${table.revision} > 0`),
  check("loan_financing_schedules_reference_check", sql`length(trim(${table.reference})) > 0`),
  check("loan_financing_schedules_installments_check", sql`CASE WHEN jsonb_typeof(${table.installments}) = 'array' THEN jsonb_array_length(${table.installments}) BETWEEN 1 AND 240 ELSE false END`),
]);
