import { sql } from "drizzle-orm";
import { boolean, check, index, integer, numeric, pgTable, timestamp, varchar } from "drizzle-orm/pg-core";
import type { CashRiskHorizon, ReserveMethod } from "../../modules/finance/finance.cashRisk.calculations.js";
import { businesses } from "./businesses.js";

export const cashRiskPolicies = pgTable("cash_risk_policies", {
  businessId: integer("business_id").primaryKey().references(() => businesses.id, { onDelete: "cascade" }),
  currency: varchar({ length: 3 }).notNull(),
  reserveMethod: varchar("reserve_method", { length: 16 }).$type<ReserveMethod>().notNull(),
  reserveAmount: numeric("reserve_amount", { precision: 14, scale: 2 }),
  reserveDays: integer("reserve_days"),
  horizon: varchar({ length: 2 }).$type<CashRiskHorizon>().notNull(),
  alertsEnabled: boolean("alerts_enabled").notNull(),
  cooldownHours: integer("cooldown_hours").notNull(),
  nextCheckAt: timestamp("next_check_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("cash_risk_policies_due_idx").on(table.nextCheckAt, table.businessId).where(sql`${table.alertsEnabled}`),
  check("cash_risk_policy_horizon_ck", sql`${table.horizon} IN ('7','14','30','60','90')`),
  check("cash_risk_policies_cooldown_hours_check", sql`${table.cooldownHours} BETWEEN 1 AND 168`),
  check("cash_risk_policy_reserve_ck", sql`
    (${table.reserveMethod} = 'none' AND ${table.reserveAmount} IS NULL AND ${table.reserveDays} IS NULL)
    OR (${table.reserveMethod} = 'fixed' AND ${table.reserveAmount} IS NOT NULL AND ${table.reserveAmount} > 0 AND ${table.reserveDays} IS NULL)
    OR (${table.reserveMethod} = 'expense_days' AND ${table.reserveAmount} IS NOT NULL AND ${table.reserveAmount} > 0
        AND ${table.reserveDays} IS NOT NULL AND ${table.reserveDays} BETWEEN 1 AND 365)`),
]);
