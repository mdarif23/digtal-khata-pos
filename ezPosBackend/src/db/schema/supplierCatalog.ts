import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, numeric, pgTable, serial, text, timestamp, unique, uniqueIndex, varchar, date } from "drizzle-orm/pg-core";
import { locations } from "./locations.js";
import { products } from "./products.js";
import { productVariants } from "./productVariants.js";
import { productUnitConversions } from "./productUnitConversions.js";
import { suppliers } from "./suppliers.js";

export const supplierCommercialTerms = pgTable("supplier_commercial_terms", {
  supplierId: integer("supplier_id").primaryKey(),
  businessId: integer("business_id").notNull(),
  paymentTermDays: integer("payment_term_days"),
  standardDeliveryFee: numeric("standard_delivery_fee", { precision: 12, scale: 2, mode: "number" }),
  freeDeliveryMinimum: numeric("free_delivery_minimum", { precision: 12, scale: 2, mode: "number" }),
  advancePaymentPercent: numeric("advance_payment_percent", { precision: 5, scale: 2, mode: "number" }),
  returnPolicy: text("return_policy"),
  currency: varchar({ length: 3 }).notNull(),
}, (t) => [
  foreignKey({ name: "supplier_commercial_terms_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  check("supplier_commercial_terms_values_check", sql`(${t.paymentTermDays} IS NULL OR ${t.paymentTermDays} BETWEEN 0 AND 365) AND (${t.advancePaymentPercent} IS NULL OR ${t.advancePaymentPercent} BETWEEN 0 AND 100) AND (${t.standardDeliveryFee} IS NULL OR ${t.standardDeliveryFee} >= 0) AND (${t.freeDeliveryMinimum} IS NULL OR ${t.freeDeliveryMinimum} >= 0)`),
]);

export const supplierProducts = pgTable("supplier_products", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  variantId: integer("variant_id").notNull(),
  supplierCode: varchar("supplier_code", { length: 100 }),
  supplierName: varchar("supplier_name", { length: 150 }),
  supplierBarcode: varchar("supplier_barcode", { length: 100 }),
  availability: varchar({ length: 20 }).notNull().default("unknown"),
  availabilityCheckedOn: date("availability_checked_on"),
  notes: text(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("supplier_products_variant_idx").on(t.businessId, t.variantId, t.supplierId),
  unique("supplier_products_id_business_uq").on(t.id, t.businessId),
  unique("supplier_products_pair_uq").on(t.businessId, t.supplierId, t.variantId),
  foreignKey({ name: "supplier_products_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_products_variant_fk", columns: [t.variantId, t.businessId], foreignColumns: [productVariants.id, productVariants.businessId] }),
  check("supplier_products_availability_check", sql`${t.availability} IN ('unknown', 'available', 'unavailable', 'discontinued') AND (${t.availability} = 'unknown') = (${t.availabilityCheckedOn} IS NULL)`),
]);

export const supplierPurchaseUnits = pgTable("supplier_purchase_units", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  supplierProductId: integer("supplier_product_id").notNull(),
  uomConversionId: integer("uom_conversion_id"),
  unitName: varchar("unit_name", { length: 100 }).notNull(),
  conversionFactor: numeric("conversion_factor", { precision: 14, scale: 6, mode: "number" }).notNull(),
  minimumQuantity: numeric("minimum_quantity", { precision: 14, scale: 6, mode: "number" }),
  orderIncrement: numeric("order_increment", { precision: 14, scale: 6, mode: "number" }),
  quotedPrice: numeric("quoted_price", { precision: 14, scale: 2, mode: "number" }),
  quotedOn: date("quoted_on"),
  validThrough: date("valid_through"),
  currency: varchar({ length: 3 }).notNull(),
  priceTiers: jsonb("price_tiers").$type<{ minimumQuantity: number; unitPrice: number }[]>().notNull().default([]),
}, (t) => [
  uniqueIndex("supplier_purchase_units_offer_uq").on(t.supplierProductId, sql`coalesce(${t.uomConversionId}, 0)`),
  foreignKey({ name: "supplier_purchase_units_product_fk", columns: [t.supplierProductId, t.businessId], foreignColumns: [supplierProducts.id, supplierProducts.businessId] }).onDelete("cascade"),
  foreignKey({ name: "supplier_purchase_units_uom_fk", columns: [t.uomConversionId, t.businessId], foreignColumns: [productUnitConversions.id, productUnitConversions.businessId] }),
  check("supplier_purchase_units_values_check", sql`${t.conversionFactor} > 0 AND (${t.minimumQuantity} IS NULL OR ${t.minimumQuantity} > 0) AND (${t.orderIncrement} IS NULL OR ${t.orderIncrement} > 0) AND (${t.quotedPrice} IS NULL OR ${t.quotedPrice} >= 0)`),
  check("supplier_purchase_units_quote_dates_check", sql`(${t.quotedPrice} IS NULL) = (${t.quotedOn} IS NULL) AND (${t.validThrough} IS NULL OR (${t.quotedOn} IS NOT NULL AND ${t.validThrough} >= ${t.quotedOn}))`),
  check("supplier_purchase_units_price_tiers_check", sql`CASE WHEN jsonb_typeof(${t.priceTiers}) = 'array' THEN jsonb_array_length(${t.priceTiers}) <= 20 AND (${t.quotedPrice} IS NOT NULL OR ${t.priceTiers} = '[]'::jsonb) ELSE false END`),
]);

export const supplierServiceLocations = pgTable("supplier_service_locations", {
  businessId: integer("business_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  locationId: integer("location_id").notNull(),
}, (t) => [
  unique("supplier_service_locations_uq").on(t.businessId, t.supplierId, t.locationId),
  foreignKey({ name: "supplier_service_locations_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_service_locations_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
]);

export const preferredSuppliers = pgTable("preferred_suppliers", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  productId: integer("product_id"),
  variantId: integer("variant_id"),
  locationId: integer("location_id"),
}, (t) => [
  unique("preferred_suppliers_scope_uq").on(t.businessId, t.locationId, t.productId, t.variantId).nullsNotDistinct(),
  foreignKey({ name: "preferred_suppliers_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "preferred_suppliers_product_fk", columns: [t.productId, t.businessId], foreignColumns: [products.id, products.businessId] }),
  foreignKey({ name: "preferred_suppliers_variant_fk", columns: [t.variantId, t.businessId], foreignColumns: [productVariants.id, productVariants.businessId] }),
  foreignKey({ name: "preferred_suppliers_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  check("preferred_suppliers_scope_check", sql`${t.productId} IS NULL OR ${t.variantId} IS NULL`),
]);
