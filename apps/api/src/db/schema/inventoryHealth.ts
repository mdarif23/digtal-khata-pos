import { sql, type SQLWrapper } from "drizzle-orm";
import { check, foreignKey, integer, pgTable, primaryKey, timestamp } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { categories } from "./categories.js";

const thresholdColumns = () => ({
  slowDays: integer("slow_days").notNull(),
  atRiskDays: integer("at_risk_days").notNull(),
  deadDays: integer("dead_days").notNull(),
  newDays: integer("new_days").notNull(),
  neverSoldDays: integer("never_sold_days").notNull(),
  lookbackDays: integer("lookback_days").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

function thresholdsCheck(t: Record<keyof Omit<ReturnType<typeof thresholdColumns>, "updatedAt">, SQLWrapper>) {
  return sql`${t.slowDays} >= 1 AND ${t.slowDays} < ${t.atRiskDays}
    AND ${t.atRiskDays} < ${t.deadDays} AND ${t.deadDays} <= 730
    AND ${t.newDays} >= 1 AND ${t.newDays} <= ${t.neverSoldDays}
    AND ${t.neverSoldDays} <= 730 AND ${t.lookbackDays} BETWEEN 7 AND 365`;
}

export const inventoryHealthSettings = pgTable("inventory_health_settings", {
  businessId: integer("business_id").primaryKey().references(() => businesses.id, { onDelete: "cascade" }),
  ...thresholdColumns(),
}, (t) => [check("inventory_health_settings_thresholds_check", thresholdsCheck(t))]);

export const inventoryHealthCategoryRules = pgTable("inventory_health_category_rules", {
  businessId: integer("business_id").notNull(),
  categoryId: integer("category_id").notNull(),
  slowDays: integer("slow_days"),
  atRiskDays: integer("at_risk_days"),
  deadDays: integer("dead_days"),
  newDays: integer("new_days"),
  neverSoldDays: integer("never_sold_days"),
  lookbackDays: integer("lookback_days"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ columns: [t.businessId, t.categoryId] }),
  foreignKey({
    name: "inventory_health_category_business_fk",
    columns: [t.categoryId, t.businessId],
    foreignColumns: [categories.id, categories.businessId],
  }).onDelete("cascade"),
  check("inventory_health_category_thresholds_check", sql`
    ${t.slowDays} BETWEEN 1 AND 730 AND ${t.atRiskDays} BETWEEN 1 AND 730
    AND ${t.deadDays} BETWEEN 1 AND 730 AND ${t.newDays} BETWEEN 1 AND 730
    AND ${t.neverSoldDays} BETWEEN 1 AND 730 AND ${t.lookbackDays} BETWEEN 7 AND 365
    AND ${t.slowDays} < ${t.atRiskDays} AND ${t.atRiskDays} < ${t.deadDays}
    AND ${t.slowDays} < ${t.deadDays} AND ${t.newDays} <= ${t.neverSoldDays}`),
]);
