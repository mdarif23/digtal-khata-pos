import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { productUnitConversions } from "../../db/schema/productUnitConversions.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { units } from "../../db/schema/units.js";
import { getDocumentBranding } from "../documentSettings/documentSettings.service.js";
import { getPurchaseDetail } from "../purchases/purchases.service.js";
import {
  renderPurchaseOrderHtml,
  type PurchaseOrderDocumentItem,
  type PurchaseOrderDocumentPurchase,
} from "./purchaseOrderHtml.js";
import { renderHtmlToPdf } from "./pdf.service.js";

/**
 * Purchase order document service (Phase P1). Reuses `getPurchaseDetail`
 * verbatim so the document's financial values are THE SAME stored figures
 * the details drawer shows — never a parallel calculation (master rule:
 * the PDF must display the same values as the details page, and
 * sending/downloading must never touch inventory, payments or costs).
 */

export interface PurchaseDocumentHtml {
  html: string;
  purchaseOrderNumber: string;
  filename: string;
}

export interface PurchaseDocumentPdf {
  pdf: Buffer;
  purchaseOrderNumber: string;
  filename: string;
}

/** Supplier contact fields joined separately (detail header joins only name/phone). */
async function getSupplierContact(
  businessId: number,
  supplierId: number | null,
): Promise<{ email: string | null; address: string | null }> {
  if (supplierId === null) return { email: null, address: null };
  const [row] = await db
    .select({ email: suppliers.email, address: suppliers.address })
    .from(suppliers)
    .where(and(eq(suppliers.id, supplierId), eq(suppliers.businessId, businessId)))
    .limit(1);
  return { email: row?.email ?? null, address: row?.address ?? null };
}

/** Names for the UOM snapshot's packaging units (one batched query). */
async function getEnteredUnitNames(
  businessId: number,
  conversionIds: number[],
): Promise<Map<number, string>> {
  if (conversionIds.length === 0) return new Map();
  const rows = await db
    .select({
      uomConversionId: productUnitConversions.id,
      unitName: units.name,
    })
    .from(productUnitConversions)
    .innerJoin(units, eq(units.id, productUnitConversions.unitId))
    .where(
      and(
        eq(productUnitConversions.businessId, businessId),
        inArray(productUnitConversions.id, conversionIds),
      ),
    );
  return new Map(rows.map((row) => [row.uomConversionId, row.unitName]));
}

/**
 * Deliver-to location: the purchase's recorded receiving location when one
 * is stamped (first receive wins), otherwise the caller's active location —
 * an ordered PO that has never been received is delivered to wherever the
 * operator is working.
 */
async function getDeliverToLocationName(
  businessId: number,
  purchaseLocationId: number | null,
  activeLocationId: number,
): Promise<string | null> {
  const locationId = purchaseLocationId ?? activeLocationId;
  const [row] = await db
    .select({ name: locations.name })
    .from(locations)
    .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)))
    .limit(1);
  return row?.name ?? null;
}

/**
 * Builds the PO document HTML from live purchase data. `activeLocationId`
 * comes from the verified request context (never a client body).
 */
export async function getPurchaseDocumentHtml(
  businessId: number,
  purchaseId: number,
  activeLocationId: number,
): Promise<PurchaseDocumentHtml> {
  const detail = await getPurchaseDetail(businessId, purchaseId);
  const { purchase, items } = detail;

  const [branding, supplierContact, unitNames, deliverTo] = await Promise.all([
    getDocumentBranding(businessId),
    getSupplierContact(businessId, purchase.supplierId),
    getEnteredUnitNames(
      businessId,
      [
        ...new Set(
          items
            .map((item) => item.uomConversionId)
            .filter((id): id is number => id != null),
        ),
      ].sort((a, b) => a - b),
    ),
    getDeliverToLocationName(
      businessId,
      purchase.locationId,
      activeLocationId,
    ),
  ]);

  const documentPurchase: PurchaseOrderDocumentPurchase = {
    purchaseOrderNumber: purchase.purchaseOrderNumber,
    purchaseDate: purchase.purchaseDate,
    expectedDeliveryDate: purchase.expectedDeliveryDate ?? null,
    status: purchase.status,
    notes: purchase.notes,
    subtotal: purchase.subtotal,
    discount: purchase.discount,
    tax: purchase.tax,
    shippingCost: purchase.shippingCost,
    totalAmount: purchase.totalAmount,
    purchaseRevision: purchase.purchaseRevision,
    supplierName: purchase.supplierName,
    supplierPhone: purchase.supplierPhone,
    supplierEmail: supplierContact.email,
    supplierAddress: supplierContact.address,
    locationName: deliverTo,
  };

  const documentItems: PurchaseOrderDocumentItem[] = items.map((item) => ({
    productName: item.productName,
    variantName: item.variantName,
    variantSku: item.variantSku,
    quantity: item.quantity,
    baseUnitName: item.productUnit,
    unitCost: item.unitCost,
    discount: item.discount,
    tax: item.tax,
    total: item.total,
    enteredQuantity: item.enteredQuantity,
    enteredUnitPrice: item.enteredUnitPrice,
    enteredUnitName:
      item.uomConversionId != null
        ? (unitNames.get(item.uomConversionId) ?? null)
        : null,
  }));

  const { html } = renderPurchaseOrderHtml({
    purchase: documentPurchase,
    items: documentItems,
    branding,
  });

  return {
    html,
    purchaseOrderNumber: purchase.purchaseOrderNumber,
    filename: `${purchase.purchaseOrderNumber}.pdf`,
  };
}

/** HTML → PDF via headless Chromium (same renderer as preview/print). */
export async function getPurchaseDocumentPdf(
  businessId: number,
  purchaseId: number,
  activeLocationId: number,
): Promise<PurchaseDocumentPdf> {
  const document = await getPurchaseDocumentHtml(
    businessId,
    purchaseId,
    activeLocationId,
  );
  const pdf = await renderHtmlToPdf(document.html);
  return {
    pdf,
    purchaseOrderNumber: document.purchaseOrderNumber,
    filename: document.filename,
  };
}
