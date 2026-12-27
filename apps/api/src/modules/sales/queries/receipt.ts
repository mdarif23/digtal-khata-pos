import { and, asc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../../db/schema/index.js";
import { customers } from "../../../db/schema/customers.js";
import { products } from "../../../db/schema/products.js";
import { productUnitConversions } from "../../../db/schema/productUnitConversions.js";
import { productVariants } from "../../../db/schema/productVariants.js";
import { saleItems } from "../../../db/schema/saleItems.js";
import { salePayments } from "../../../db/schema/salePayments.js";
import { sales } from "../../../db/schema/sales.js";
import { units } from "../../../db/schema/units.js";
import { users } from "../../../db/schema/users.js";
import { assertLocationInScope } from "../../../middleware/location.js";
import { NotFoundError } from "../../../utils/handleError.js";
import { roundMoney } from "../../../utils/roundMoney.js";
import { buildVariantOptionsLabel } from "../../../utils/variantDisplay.js";
import {
  getDocumentBranding,
  getDocumentSettings,
} from "../../documentSettings/documentSettings.service.js";
import {
  getSerialsForSale,
  getWarrantiesForSale,
} from "../../warranty/warranty.service.js";

/** The units table aliased for the ENTERED unit join on UOM sale lines. */
const enteredUnits = alias(units, "entered_units");

/** Per-line warranty summary embedded in the receipt payload. */
export interface WarrantyReceiptSummary {
  timezone: string;
  warrantyNumber: string;
  terms: string | null;
  provider: string;
  warrantyType: string;
  duration: number;
  durationUnit: string;
  startDate: Date;
  validUntil: Date;
}

export async function readSaleReceipt(businessId: number, saleId: number, allowedLocationIds?: number[] | null,
  options: { includeCouponInDiscount?: boolean } = {}) {
  const [sale] = await db
    .select({
      id: sales.id,
      invoiceNumber: sales.invoiceNumber,
      counterDelivery: sales.counterDelivery,
      locationId: sales.locationId,
      deliveryFee: sales.deliveryFee,
      saleDate: sales.saleDate,
      createdAt: sales.createdAt,
      subtotal: sales.subtotal,
      // Installed receipts show one savings total. The sale ledger stores coupons separately.
      discount: options.includeCouponInDiscount
        ? sql<number>`coalesce(${sales.discount},0) + coalesce((
            SELECT cr.discount_amount FROM coupon_redemptions cr
            WHERE cr.business_id=${sales.businessId} AND cr.sale_id=${sales.id}
          ),0)`
        : sales.discount,
      vat: sales.vat,
      finalTotal: sales.finalTotal,
      dueAmount: sales.dueAmount,
      paymentStatus: sales.paymentStatus,
      note: sales.note,
      customerId: sales.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      customerAddress: customers.address,
      cashierName: users.fullName,
      charges: sql<{ id: number; label: string; amount: number }[]>`COALESCE((
        SELECT json_agg(json_build_object('id', sc.id, 'label', sc.label, 'amount', sc.amount)
                        ORDER BY sc.sort_order, sc.id)
        FROM sale_charges sc WHERE sc.business_id = ${sales.businessId} AND sc.sale_id = ${sales.id}
      ), '[]'::json)`,
    })
    .from(sales)
    .leftJoin(customers, eq(sales.customerId, customers.id))
    .leftJoin(users, eq(sales.cashierUserId, users.id))
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
    .limit(1);

  if (!sale) {
    throw new NotFoundError(`Sale #${saleId} not found`);
  }

  assertLocationInScope(sale.locationId, allowedLocationIds);

  // Scope checks precede both independent receipt reads. Limit the fan-out to two.
  const [items, payments] = await Promise.all([
    db
      .select({
        id: saleItems.id,
        variantId: saleItems.variantId,
        productName: products.name,
        sku: productVariants.sku,
        optionValues: sql<string[]>`ARRAY(
          SELECT coalesce(vo.value, '') FROM variant_values vv
          JOIN variant_options vo ON vo.id = vv.option_id AND vo.business_id = vv.business_id
          WHERE vv.variant_id = ${saleItems.variantId} AND vv.business_id = ${saleItems.businessId}
          ORDER BY vv.option_id
        )`,
        barcode: productVariants.barcode,
        quantity: saleItems.quantity,
        unitPrice: saleItems.sellingPrice,
        discount: saleItems.discount,
        lineTotal: saleItems.lineTotal,
        taxAmount: saleItems.taxAmount,
        taxDetail: saleItems.taxDetail,
        // Discount attribution snapshots (Phases 4-6): the receipt/invoice
        // renders the automatic group + promotion lines and override notes.
        priceAdjustments: saleItems.priceAdjustments,
        unitName: units.abbreviation,
        // UOM snapshot (migration 0062): receipts can show "1 Box" instead of
        // "12 pcs" when the line was sold in a packaging unit.
        enteredQuantity: saleItems.enteredQuantity,
        enteredUnitPrice: saleItems.enteredUnitPrice,
        conversionFactor: saleItems.conversionFactor,
        enteredUnitAbbreviation: enteredUnits.abbreviation,
      })
      .from(saleItems)
      .innerJoin(productVariants, eq(saleItems.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(units, eq(products.unitId, units.id))
      .leftJoin(
        productUnitConversions,
        and(
          eq(productUnitConversions.id, saleItems.uomConversionId),
          eq(productUnitConversions.businessId, saleItems.businessId),
        ),
      )
      .leftJoin(
        enteredUnits,
        eq(enteredUnits.id, productUnitConversions.unitId),
      )
      .where(
        and(
          eq(saleItems.saleId, saleId),
          eq(saleItems.businessId, businessId),
        ),
      )
      .orderBy(asc(saleItems.id)),
    db
      .select({
        id: salePayments.id,
        method: salePayments.paymentMethod,
        amount: salePayments.amount,
        tendered: salePayments.tendered,
        reference: salePayments.reference,
        paymentDate: salePayments.paymentDate,
      })
      .from(salePayments)
      .where(
        and(
          eq(salePayments.saleId, saleId),
          eq(salePayments.businessId, businessId),
        ),
      )
      .orderBy(asc(salePayments.id)),
  ]);

  const totalPaid = payments.reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  const change = payments.reduce((max, p) => {
    if (p.method === 'cash' && p.tendered != null) {
      const diff = Number(p.tendered) - Number(p.amount);
      return diff > 0 ? diff : max;
    }
    return max;
  }, 0);

  // P3 Phase 1 (F1): named sale-level charges ride along for the receipt /
  // invoice renderers and the CFD paid screen.
  const chargeRows = sale.charges;
  const chargesTotal = roundMoney(
    chargeRows.reduce((sum, c) => sum + Number(c.amount), 0),
  );

  // Document branding + active templates ride along with every receipt, so
  // the printed output always matches the business's saved customization.
  // Financial values above stay sourced from the immutable sale rows.
  const [branding, documentSettings] = await Promise.all([
    getDocumentBranding(businessId),
    getDocumentSettings(businessId),
  ]);

  // Warranty enrichment (migration 0064): per-line serial texts + warranty
  // snapshots so receipts/invoices can print warranty sub-lines. Additive —
  // consumers that don't know the fields ignore them.
  const [serialRows, warrantyRows] = await Promise.all([
    getSerialsForSale(businessId, saleId),
    getWarrantiesForSale(businessId, saleId),
  ]);
  const serialsByItem = new Map<number, string[]>();
  for (const row of serialRows) {
    if (row.saleItemId == null) continue;
    const list = serialsByItem.get(row.saleItemId) ?? [];
    list.push(row.serialNumber);
    serialsByItem.set(row.saleItemId, list);
  }
  const warrantyByItem = new Map<number, WarrantyReceiptSummary>();
  for (const row of warrantyRows) {
    // First warranty per line is the display row (quantity lines have one;
    // serial lines share the same terms per unit).
    if (!warrantyByItem.has(row.saleItemId)) {
      warrantyByItem.set(row.saleItemId, {
        warrantyNumber: row.warrantyNumber,
        terms: row.terms,
        timezone: row.timezone,
        provider: row.provider,
        warrantyType: row.warrantyType,
        duration: row.duration,
        durationUnit: row.durationUnit,
        startDate: row.startDate,
        validUntil: row.expiryDate,
      });
    }
  }

  return {
    saleId: sale.id,
    ...(sale.counterDelivery && { counterDelivery: true }),
    invoiceNumber: sale.invoiceNumber,
    saleDate: sale.saleDate,
    createdAt: sale.createdAt,
    cashierName: sale.cashierName ?? null,
    customer: sale.customerId
      ? {
          id: sale.customerId,
          name: sale.customerName ?? 'Customer',
          phone: sale.customerPhone ?? null,
          address: sale.customerAddress ?? null,
        }
      : null,
    business: branding,
    documentSettings,
    items: items.map((item) => {
      const optLabel = buildVariantOptionsLabel(item.optionValues);
      const variantName = optLabel !== "" ? optLabel : (item.sku || null);
      return {
        id: item.id,
        variantId: item.variantId,
        productName: item.productName,
        variantName,
        sku: item.sku,
        barcode: item.barcode,
        unitName: item.unitName ?? null,
        quantity: Number(item.quantity),
        unitPrice: Number(item.unitPrice),
        discount: Number(item.discount),
        lineTotal: Number(item.lineTotal),
        taxAmount: Number(item.taxAmount),
        taxDetail: item.taxDetail,
        // Attribution snapshots for the receipt breakdown (Phases 4-6).
        priceAdjustments: item.priceAdjustments ?? [],
        // UOM snapshot (migration 0062): receipts can show "1 Box" instead
        // of "12 pcs" when the line was sold in a packaging unit.
        enteredQuantity: item.enteredQuantity == null ? null : Number(item.enteredQuantity),
        enteredUnitPrice: item.enteredUnitPrice == null ? null : Number(item.enteredUnitPrice),
        conversionFactor: item.conversionFactor == null ? null : Number(item.conversionFactor),
        enteredUnitAbbreviation: item.enteredUnitAbbreviation ?? null,
        serialNumbers: serialsByItem.get(item.id) ?? undefined,
        warranty: warrantyByItem.get(item.id) ?? undefined,
      };
    }),
    subtotal: Number(sale.subtotal ?? 0),
    discount: Number(sale.discount ?? 0),
    vat: Number(sale.vat ?? 0),
    ...(sale.counterDelivery || Number(sale.deliveryFee) > 0
      ? { deliveryFee: Number(sale.deliveryFee ?? 0) }
      : {}),
    charges: chargeRows.map((c) => ({
      id: c.id,
      label: c.label,
      amount: Number(c.amount),
    })),
    chargesTotal,
    finalTotal: Number(sale.finalTotal ?? 0),
    dueAmount: Number(sale.dueAmount ?? 0),
    paidAmount: Number(totalPaid),
    change: Number(change),
    paymentStatus: sale.paymentStatus,
    note: sale.note,
    payments: payments.map((p) => ({
      id: p.id,
      method: p.method,
      amount: Number(p.amount),
      tendered: p.tendered != null ? Number(p.tendered) : null,
      reference: p.reference,
      paymentDate: p.paymentDate,
    })),
  };
}
