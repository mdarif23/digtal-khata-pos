import { sql } from "drizzle-orm";
import {
  check,
  doublePrecision,
  foreignKey,
  index,
  jsonb,
  pgTable,
  serial,
  integer,
  unique,
  text,
  numeric,
} from "drizzle-orm/pg-core";
import { sales } from "./sales.js";
import { productVariants } from "./productVariants.js";
import { productUnitConversions } from "./productUnitConversions.js";
import { businesses } from "./businesses.js";
import { businessMemberships } from "./businessMemberships.js";
import type { SalePriceAdjustment } from "./pricing.js";

export const saleItems = pgTable(
  "sale_items",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    saleId: integer("sale_id").notNull(),
    variantId: integer("variant_id").notNull(),
    /** Phase 4: float8 — weight variants record fractional sales. */
    quantity: doublePrecision("quantity").notNull(),
    sellingPrice: numeric("selling_price", {
      precision: 14,
      scale: 6,
      mode: "number",
    }).notNull(),
    discount: numeric("discount", { precision: 12, scale: 2, mode: "number" })
      .default(0)
      .notNull(),
    // productNameAtSale: text("product_name_at_sale").notNull(),
    costAtSale: numeric("cost_at_sale", {
      precision: 14,
      scale: 6,
      mode: "number",
    }).notNull(),
    commissionRevenue: numeric("commission_revenue", { precision: 14, scale: 2 }),
    commissionCost: numeric("commission_cost", { precision: 14, scale: 2 }),
    commissionMembershipId: integer("commission_membership_id"),
    commissionUserId: integer("commission_user_id"),
    lineTotal: numeric("line_total", {
      precision: 12,
      scale: 2,
      mode: "number",
    }).notNull(),
    /**
     * Historical tax snapshot (Module 4): the tax content of this line at
     * transaction time. Exclusive taxes are added on top of lineTotal;
     * inclusive taxes are extracted from it. taxDetail preserves the exact
     * rules applied (id, name, rate, mode, per-rule amount) so editing or
     * deactivating a tax rate can never rewrite financial history.
     */
    taxAmount: numeric("tax_amount", {
      precision: 12,
      scale: 2,
      mode: "number",
    })
      .default(0)
      .notNull(),
    taxDetail: jsonb("tax_detail")
      .$type<
        {
          taxRateId: number;
          name: string;
          rate: number;
          isInclusive: boolean;
          amount: number;
        }[]
      >()
      .default([])
      .notNull(),
    /**
     * UOM snapshot (migration 0062): the selling unit the cashier selected,
     * its price per entered unit, and the factor AT TRANSACTION TIME.
     * Stored quantity/sellingPrice/costAtSale stay BASE-unit (see
     * productUnitConversions.ts) so FIFO, COGS, GL and report math keep
     * their meaning. NULL = sold in the product's base unit (legacy rows).
     */
    uomConversionId: integer("uom_conversion_id"),
    enteredQuantity: numeric("entered_quantity", {
      precision: 12,
      scale: 3,
      mode: "number",
    }),
    enteredUnitPrice: numeric("entered_unit_price", {
      precision: 14,
      scale: 6,
      mode: "number",
    }),
    conversionFactor: numeric("conversion_factor", {
      precision: 14,
      scale: 6,
      mode: "number",
    }),
    /**
     * Pricing adjustments snapshot (migration 0063): the group/promotion/
     * manual/coupon discounts applied to this line, in application order,
     * with amounts and source ids. The sales header `discount` keeps its
     * existing meaning; this column carries the attribution group-
     * profitability and promotion-performance reports need.
     */
    priceAdjustments: jsonb("price_adjustments")
      .$type<SalePriceAdjustment[]>()
      .default([])
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.commissionMembershipId, table.businessId, table.commissionUserId],
      foreignColumns: [businessMemberships.id, businessMemberships.businessId, businessMemberships.userId],
      name: "sale_items_commission_membership_fk",
    }),
    check("sale_items_commission_identity_ck",
      sql`(${table.commissionMembershipId} IS NULL) = (${table.commissionUserId} IS NULL)`),
    index("sale_items_business_id_idx").on(table.businessId),
    index("crm_sale_items_sale_idx").on(table.businessId, table.saleId),
    // Demand analytics/conversion reads sale_items by variant (phase 6, migration 0100).
    index("sale_items_business_variant_idx").on(table.businessId, table.variantId),
    unique("sale_items_id_business_uq").on(table.id, table.businessId),
    foreignKey({
      columns: [table.saleId, table.businessId],
      foreignColumns: [sales.id, sales.businessId],
      name: "sale_items_sale_business_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.variantId, table.businessId],
      foreignColumns: [productVariants.id, productVariants.businessId],
      name: "sale_items_variant_business_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [table.uomConversionId, table.businessId],
      foreignColumns: [productUnitConversions.id, productUnitConversions.businessId],
      name: "sale_items_uom_business_fkey",
    }),
  ],
);
