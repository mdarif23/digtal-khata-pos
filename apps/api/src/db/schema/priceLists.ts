import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, numeric, pgTable, serial, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { categories } from "./categories.js";
import { products } from "./products.js";
import { productVariants } from "./productVariants.js";
import { brands } from "./brands.js";
import { customers } from "./customers.js";
import { locations } from "./locations.js";
import { customerGroups } from "./pricing.js";

export const priceLists = pgTable("price_lists", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  name: varchar({ length: 80 }).notNull(),
  kind: varchar({ length: 10, enum: ["retail", "wholesale"] }).notNull(),
  priority: integer().notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  revision: integer().notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("price_lists_id_business_uq").on(t.id, t.businessId),
  unique("price_lists_name_uq").on(t.businessId, t.name),
  check("price_lists_kind_check", sql`${t.kind} IN ('retail', 'wholesale')`),
]);

export const priceListRules = pgTable("price_list_rules", {
  id: serial().primaryKey(),
  listId: integer("list_id").notNull(),
  businessId: integer("business_id").notNull(),
  variantId: integer("variant_id"),
  productId: integer("product_id"),
  categoryId: integer("category_id"),
  brandId: integer("brand_id"),
  minQuantity: numeric("min_quantity", { precision: 15, scale: 3, mode: "number" }).notNull().default(0),
  maxQuantity: numeric("max_quantity", { precision: 15, scale: 3, mode: "number" }),
  method: varchar({ length: 12, enum: ["fixed", "amount", "percentage", "markup", "margin"] }).notNull(),
  value: numeric({ precision: 15, scale: 3, mode: "number" }).notNull(),
}, (t) => [
  index("price_list_rules_business_list_idx").on(t.businessId, t.listId),
  foreignKey({ name: "plr_list_fk", columns: [t.listId, t.businessId], foreignColumns: [priceLists.id, priceLists.businessId] }).onDelete("cascade"),
  foreignKey({ name: "plr_variant_fk", columns: [t.variantId, t.businessId], foreignColumns: [productVariants.id, productVariants.businessId] }).onDelete("cascade"),
  foreignKey({ name: "plr_product_fk", columns: [t.productId, t.businessId], foreignColumns: [products.id, products.businessId] }).onDelete("cascade"),
  foreignKey({ name: "plr_category_fk", columns: [t.categoryId, t.businessId], foreignColumns: [categories.id, categories.businessId] }).onDelete("cascade"),
  foreignKey({ name: "plr_brand_fk", columns: [t.brandId, t.businessId], foreignColumns: [brands.id, brands.businessId] }).onDelete("cascade"),
  check("plr_scope_check", sql`num_nonnulls(${t.variantId}, ${t.productId}, ${t.categoryId}, ${t.brandId}) <= 1`),
  check("plr_quantity_check", sql`${t.minQuantity} >= 0 AND (${t.maxQuantity} IS NULL OR ${t.maxQuantity} >= ${t.minQuantity})`),
  check("plr_method_check", sql`
    (${t.method} = 'fixed' AND ${t.value} >= 0 AND ${t.value} = ROUND(${t.value}, 2))
    OR (${t.method} = 'amount' AND ${t.value} = ROUND(${t.value}, 2))
    OR (${t.method} = 'percentage' AND ${t.value} >= -100)
    OR (${t.method} = 'markup' AND ${t.value} >= 0)
    OR (${t.method} = 'margin' AND ${t.value} >= 0 AND ${t.value} < 100)`),
]);

export const priceListAssignments = pgTable("price_list_assignments", {
  id: serial().primaryKey(),
  listId: integer("list_id").notNull(),
  businessId: integer("business_id").notNull(),
  customerId: integer("customer_id"),
  groupId: integer("group_id"),
  locationId: integer("location_id"),
  channel: varchar({ length: 20, enum: ["pos", "custom_storefront", "woocommerce"] }),
}, (t) => [
  index("price_list_assignments_business_list_idx").on(t.businessId, t.listId),
  foreignKey({ name: "pla_list_fk", columns: [t.listId, t.businessId], foreignColumns: [priceLists.id, priceLists.businessId] }).onDelete("cascade"),
  foreignKey({ name: "pla_customer_fk", columns: [t.customerId, t.businessId], foreignColumns: [customers.id, customers.businessId] }).onDelete("cascade"),
  foreignKey({ name: "pla_group_fk", columns: [t.groupId, t.businessId], foreignColumns: [customerGroups.id, customerGroups.businessId] }).onDelete("cascade"),
  foreignKey({ name: "pla_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }).onDelete("cascade"),
  check("pla_channel_check", sql`${t.channel} IN ('pos', 'custom_storefront', 'woocommerce')`),
  check("pla_audience_check", sql`num_nonnulls(${t.customerId}, ${t.groupId}) <= 1`),
]);
