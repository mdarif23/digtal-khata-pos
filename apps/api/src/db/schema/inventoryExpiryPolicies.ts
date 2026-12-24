import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, integer, pgTable, serial, uniqueIndex } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { categories } from "./categories.js";
import { products } from "./products.js";

export const inventoryExpiryPolicies = pgTable("inventory_expiry_policies", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  categoryId: integer("category_id"),
  productId: integer("product_id"),
  requireExpiry: boolean("require_expiry"),
  minReceiveDays: integer("min_receive_days"),
  minSaleDays: integer("min_sale_days"),
  requireExactBatch: boolean("require_exact_batch"),
}, (table) => [
  check("inventory_expiry_policy_scope_check", sql`${table.categoryId} IS NULL OR ${table.productId} IS NULL`),
  check("inventory_expiry_policy_receive_check", sql`${table.minReceiveDays} BETWEEN 0 AND 3650`),
  check("inventory_expiry_policy_sale_check", sql`${table.minSaleDays} BETWEEN 0 AND 3650`),
  foreignKey({
    name: "inventory_expiry_policy_category_fk",
    columns: [table.categoryId, table.businessId],
    foreignColumns: [categories.id, categories.businessId],
  }).onDelete("cascade"),
  foreignKey({
    name: "inventory_expiry_policy_product_fk",
    columns: [table.productId, table.businessId],
    foreignColumns: [products.id, products.businessId],
  }).onDelete("cascade"),
  uniqueIndex("inventory_expiry_policy_default_uq").on(table.businessId)
    .where(sql`${table.categoryId} IS NULL AND ${table.productId} IS NULL`),
  uniqueIndex("inventory_expiry_policy_category_uq").on(table.businessId, table.categoryId)
    .where(sql`${table.categoryId} IS NOT NULL`),
  uniqueIndex("inventory_expiry_policy_product_uq").on(table.businessId, table.productId)
    .where(sql`${table.productId} IS NOT NULL`),
]);
