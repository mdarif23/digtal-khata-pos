import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../../db/schema/index.js";
import { categories } from "../../../db/schema/categories.js";
import { customers } from "../../../db/schema/customers.js";
import { products } from "../../../db/schema/products.js";
import { productVariants } from "../../../db/schema/productVariants.js";
import { saleItems } from "../../../db/schema/saleItems.js";
import { saleRefundItems } from "../../../db/schema/saleRefundItems.js";
import { saleRefunds } from "../../../db/schema/saleRefunds.js";
import { sales } from "../../../db/schema/sales.js";
import { serialNumbers } from "../../../db/schema/serialNumbers.js";
import { units } from "../../../db/schema/units.js";
import { variantOptions } from "../../../db/schema/variantOptions.js";
import { variantValues } from "../../../db/schema/variantValues.js";
import {
  foldVariantOptionRows,
  variantNameFromMap,
  variantOptionsFromMap,
} from "../../../utils/variantDisplay.js";
import type { HistoryPage } from "../historyPage.js";

type CatalogSearch = Pick<typeof import("../../products/catalogSearch.js"), "containsText" | "matchingVariants">;

export interface SalesHistoryOptions {
  page?: HistoryPage | undefined;
  accessibleLocationIds?: number[] | null;
}

export async function readSalesData(
  { containsText, matchingVariants }: CatalogSearch,
  businessId: number,
  opts: SalesHistoryOptions,
) {
  // L1-2: location-restricted staff must not read sales from locations they
  // are not assigned to — the route checked ACCESS but never applied it to
  // the query. Null = unrestricted caller (owner wildcard) sees all
  // locations; an empty assignment list yields no rows, never all rows.
  // `undefined` (not an empty fragment!) — and() skips undefined entries;
  // an empty sql`` emits a dangling "and" and 500s the query.
  const locationScope =
    opts.accessibleLocationIds === undefined || opts.accessibleLocationIds === null
      ? undefined
      : opts.accessibleLocationIds.length === 0
        ? sql`1 = 0`
        : inArray(sales.locationId, opts.accessibleLocationIds);

  return db.transaction(async (tx) => {
    // A newly imported tenant can have thousands of invoices while the
    // planner still estimates one. Avoid a nested scan of all its lines per
    // invoice. Qualify invoices by access first and assemble one snapshot.
    const { page } = opts;
    const search = page?.search.toLowerCase();
    const term = search && containsText(search);
    const matched = term ? sql`${sales.id} IN (
      SELECT h.id FROM sales h WHERE h.business_id = ${businessId}
        AND lower(h.invoice_number) LIKE lower(${term}) ESCAPE '!'
      ${search && /^\d+$/.test(search) ? sql`
        UNION ALL SELECT h.id FROM sales h WHERE h.business_id = ${businessId}
          AND strpos(h.id::text, ${search}) > 0
      ` : sql``}
      UNION ALL
      SELECT i.sale_id FROM sale_items i WHERE i.business_id = ${businessId}
        AND i.variant_id IN (${matchingVariants(businessId, term, { barcode: false, option: true })})
    )` : undefined;
    const returned = sql`${sales.id} IN (SELECT sale_id FROM sale_refunds WHERE business_id = ${businessId})`;
    const refundFilter = page?.refund === "refunded" ? eq(sales.status, "refunded")
      : page?.refund === "partial" ? sql`${sales.status} <> 'refunded' AND ${returned}`
      : page?.refund === "completed" ? sql`${sales.status} <> 'refunded' AND NOT (${returned})` : undefined;
    const invoiceQuery = tx.select({
        saleId: sales.id,
        invoiceNumber: sales.invoiceNumber,
        saleTotal: sales.finalTotal,
        paymentStatus: sales.paymentStatus,
        saleStatus: sales.status,
        customerName: customers.name,
        createdAt: sales.createdAt,
      })
      .from(sales)
      .leftJoin(customers, eq(sales.customerId, customers.id))
      .where(and(
        eq(sales.businessId, businessId),
        inArray(sales.status, ["completed", "refunded", "cancelled"]),
        locationScope, matched, refundFilter,
        page?.from ? sql`${sales.createdAt} >= ${page.from}::timestamptz` : undefined,
        page?.until ? sql`${sales.createdAt} < ${page.until}::timestamptz` : undefined,
      ));
    const invoices = await (page ? invoiceQuery.orderBy(desc(sales.createdAt), desc(sales.id))
      .limit(page.pageSize + 1).offset((page.page - 1) * page.pageSize) : invoiceQuery);
    const hasMore = !!page && invoices.length > page.pageSize;
    if (hasMore) invoices.pop();
    if (!invoices.length) return { items: [], hasMore };
    const byInvoice = new Map(invoices.map(invoice => [invoice.saleId, invoice]));
    const lines = await tx.select({
        saleId: saleItems.saleId,
        saleItemsId: saleItems.id,
        id: products.id,
        variantId: productVariants.id,
        productName: products.name,
        trackingType: products.trackingType,
        sku: productVariants.sku,
        barcode: productVariants.barcode,
        category: categories.name,
        cost: saleItems.costAtSale,
        price: productVariants.sellingPrice,
        soldQuantity: saleItems.quantity,
        soldPrice: saleItems.sellingPrice,
        lineTotal: saleItems.lineTotal,
        // UOM snapshot (migration 0062): sold-products can show "2 Box"
        // instead of "24 pcs" for packaging-unit lines.
        enteredQuantity: saleItems.enteredQuantity,
        enteredUnitPrice: saleItems.enteredUnitPrice,
        conversionFactor: saleItems.conversionFactor,
        unitAbbreviation: units.abbreviation,
      })
      .from(saleItems)
      .innerJoin(productVariants, eq(saleItems.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(units, eq(products.unitId, units.id))
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(and(
        eq(saleItems.businessId, businessId),
        sql`${saleItems.saleId} = ANY(${sql.param([...byInvoice.keys()])}::int[])`,
      ));
    const rows = lines.map(line => ({ ...line, ...byInvoice.get(line.saleId)! }));

    if (rows.length === 0) return { items: [], hasMore };

    // Variant option labels (one batched query for every variant on the page —
    // joining variant_values directly would fan the item rows out per option).
    const variantIds = [...new Set(rows.map((row) => row.variantId))];
    const optRows = await tx
      .select({
        variantId: variantValues.variantId,
        value: variantOptions.value,
      })
      .from(variantValues)
      .innerJoin(variantOptions, eq(variantValues.optionId, variantOptions.id))
      .where(sql`${variantValues.variantId} = ANY(${sql.param(variantIds)}::int[])`)
      .orderBy(asc(variantValues.optionId));
    const optionsByVariant = foldVariantOptionRows(optRows);

    const returnedRows = await tx
      .select({
        saleItemId: saleRefundItems.saleItemId,
        quantity: saleRefundItems.quantity,
        reason: saleRefunds.reason,
        disposition: saleRefunds.status,
      })
      .from(saleRefundItems)
      .innerJoin(saleRefunds, eq(saleRefundItems.refundId, saleRefunds.id))
      .where(
        and(
          eq(saleRefundItems.businessId, businessId),
          sql`${saleRefundItems.saleItemId} = ANY(${sql.param(rows.map(row => row.saleItemsId))}::int[])`,
        ),
      );

    const returnsByItem = new Map<
      number,
      { quantity: number; reasons: string[]; dispositions: string[] }
    >();
    for (const returned of returnedRows) {
      if (returned.saleItemId === null) continue;
      const current = returnsByItem.get(returned.saleItemId) ?? {
        quantity: 0,
        reasons: [],
        dispositions: [],
      };
      current.quantity += returned.quantity ?? 0;
      if (returned.reason) current.reasons.push(returned.reason);
      if (returned.disposition) current.dispositions.push(returned.disposition);
      returnsByItem.set(returned.saleItemId, current);
    }

    // Only include units still sold on this exact line. A returned serial
    // can be sold again and must never be offered on its old invoice.
    const serialLines = rows.filter(row => row.trackingType === "serial").map(row => row.saleItemsId);
    const serialsByLine = new Map<number, { id: number; serialNumber: string }[]>();
    if (serialLines.length) {
      const serials = await tx.select({
        id: serialNumbers.id, serialNumber: serialNumbers.serialNumber, line: serialNumbers.saleItemId,
      }).from(serialNumbers).where(and(
        eq(serialNumbers.businessId, businessId), eq(serialNumbers.status, "sold"),
        sql`${serialNumbers.saleItemId} = ANY(${sql.param(serialLines)}::int[])`,
      )).orderBy(asc(serialNumbers.id));
      for (const { line, ...serial } of serials) {
        if (line === null) continue;
        const units = serialsByLine.get(line) ?? [];
        units.push(serial);
        serialsByLine.set(line, units);
      }
    }
    const items = rows.map((row) => {
      const returned = returnsByItem.get(row.saleItemsId);
      return {
        ...row,
        variantOptions: variantOptionsFromMap(optionsByVariant, row.variantId),
        variantName: variantNameFromMap(optionsByVariant, row.variantId, row.productName),
        returnedQuantity: returned?.quantity ?? 0,
        returnReason: returned?.reasons.join(", ") ?? null,
        returnDisposition: returned?.dispositions.at(-1) ?? null,
        trackingType: row.trackingType,
        ...(row.trackingType === "serial" && { returnableSerials: serialsByLine.get(row.saleItemsId) ?? [] }),
      };
    });
    return { items, hasMore };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
