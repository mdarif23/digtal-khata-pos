import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, serial, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import type { CashRiskHorizon } from "../../modules/finance/finance.cashRisk.calculations.js";
import type { ScenarioAssumptions } from "../../modules/finance/finance.scenario.calculations.js";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

export const financialScenarios = pgTable("financial_scenarios", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  createdBy: integer("created_by").notNull().references(() => users.id),
  requestId: uuid("request_id").notNull(),
  name: varchar({ length: 80 }).notNull(),
  currency: varchar({ length: 3 }).notNull(),
  horizon: varchar({ length: 2 }).$type<CashRiskHorizon>().notNull(),
  assumptions: jsonb().$type<ScenarioAssumptions>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("financial_scenarios_request_uq").on(table.businessId, table.requestId),
  index("financial_scenarios_business_id_idx").on(table.businessId, table.id.desc()),
  check("financial_scenarios_name_check", sql`length(trim(${table.name})) > 0`),
  check("financial_scenarios_horizon_check", sql`${table.horizon} IN ('7','14','30','60','90')`),
  check("financial_scenarios_assumptions_check", sql`jsonb_typeof(${table.assumptions}) = 'object'`),
]);
