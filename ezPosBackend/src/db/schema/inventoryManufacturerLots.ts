import { sql } from "drizzle-orm";
import { check, foreignKey, integer, pgTable, serial, unique, varchar } from "drizzle-orm/pg-core";
import { productVariants } from "./productVariants.js";

export const inventoryManufacturerLots = pgTable("inventory_manufacturer_lots", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  variantId: integer("variant_id").notNull(),
  manufacturer: varchar("manufacturer", { length: 160 }).notNull(),
  lotNumber: varchar("lot_number", { length: 100 }).notNull(),
}, (table) => [
  check("inventory_manufacturer_lots_manufacturer_check",
    sql`${table.manufacturer} = btrim(${table.manufacturer}) AND ${table.manufacturer} <> ''`),
  check("inventory_manufacturer_lots_lot_number_check",
    sql`${table.lotNumber} = btrim(${table.lotNumber}) AND ${table.lotNumber} <> ''`),
  unique("inventory_manufacturer_lots_identity_uq").on(table.businessId, table.variantId, table.manufacturer, table.lotNumber),
  unique("inventory_manufacturer_lots_layer_scope_uq").on(table.id, table.businessId, table.variantId),
  foreignKey({
    name: "inventory_manufacturer_lots_variant_fk",
    columns: [table.variantId, table.businessId],
    foreignColumns: [productVariants.id, productVariants.businessId],
  }),
]);
