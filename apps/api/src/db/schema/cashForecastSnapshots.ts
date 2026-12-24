import { sql } from "drizzle-orm";
import { check, date, index, integer, jsonb, pgTable, serial, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import type { CashForecast, ForecastHorizon } from "../../modules/finance/finance.forecast.calculations.js";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

export const cashForecastSnapshots = pgTable("cash_forecast_snapshots", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  requestId: uuid("request_id").notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  cutoffAt: timestamp("cutoff_at", { withTimezone: true }).notNull(),
  originDate: date("origin_date").notNull(),
  horizon: varchar("horizon", { length: 4 }).$type<ForecastHorizon>().notNull(),
  modelVersion: varchar("model_version", { length: 30 }).notNull(),
  forecast: jsonb("forecast").$type<CashForecast>().notNull(),
}, (table) => [
  unique("cash_forecast_snapshots_request_uq").on(table.businessId, table.requestId),
  index("cash_forecast_snapshots_business_origin_idx").on(table.businessId, table.originDate.desc(), table.id.desc()),
  check("cash_forecast_snapshots_horizon_ck", sql`${table.horizon} IN ('7','14','30','60','90','180','12m')`),
  check("cash_forecast_snapshots_payload_ck", sql`jsonb_typeof(${table.forecast}) = 'object'`),
]);
