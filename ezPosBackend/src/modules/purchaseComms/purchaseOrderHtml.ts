import type { DocumentBranding } from "../documentSettings/documentSettings.service.js";
import {
  escapeAttr,
  escapeHtml,
  formatDocumentDate,
  formatMoney,
} from "./docFormat.js";

/**
 * The purchase order document renderer — the SINGLE source of the PO's
 * look. The HTML it produces is shown in the frontend preview (iframe
 * srcDoc), printed via the hidden-iframe flow, and fed to Puppeteer for
 * the download/email PDF, so all four outputs cannot drift from each
 * other or from the stored financial values (which are rendered verbatim
 * — never recalculated here).
 */

/** Header fields for the document (subset of the purchase detail). */
export interface PurchaseOrderDocumentPurchase {
  purchaseOrderNumber: string;
  purchaseDate: string | Date | null;
  expectedDeliveryDate: string | Date | null;
  status: string;
  notes: string | null;
  subtotal: number | string;
  discount: number | string;
  tax: number | string;
  shippingCost: number | string;
  totalAmount: number | string;
  purchaseRevision: number;
  supplierName: string | null;
  supplierPhone: string | null;
  supplierEmail?: string | null;
  supplierAddress?: string | null;
  /** Where the goods are to be delivered / were received. */
  locationName: string | null;
}

export interface PurchaseOrderDocumentItem {
  productName: string;
  variantName?: string | null;
  variantSku?: string | null;
  /** Base-unit ordered quantity (authoritative financial figure). */
  quantity: number | string;
  /** Base unit name from the product's unit, when known. */
  baseUnitName?: string | null;
  unitCost: number | string;
  discount: number | string;
  tax: number | string;
  /** Stored line total (DB-generated `(quantity*unit_cost)-discount+tax`). */
  total: number | string;
  /**
   * UOM snapshot (migration 0062): the packaging unit the operator typed.
   * When present the line is displayed in THAT unit with the base figure
   * secondary — exactly like the details drawer.
   */
  enteredQuantity?: number | string | null;
  enteredUnitPrice?: number | string | null;
  enteredUnitName?: string | null;
}

export interface PurchaseOrderRenderInput {
  purchase: PurchaseOrderDocumentPurchase;
  items: PurchaseOrderDocumentItem[];
  branding: DocumentBranding;
  generatedAt?: Date;
}

const STATUS_LABELS: Record<string, string> = {
  ordered: "Ordered",
  partially_received: "Partially received",
  received: "Received",
};

/**
 * Line quantity display mirrors the details drawer: the entered packaging
 * unit is primary with the base-unit figure secondary; legacy base-ordered
 * lines render exactly as before.
 */
function quantityCell(item: PurchaseOrderDocumentItem): string {
  const baseQty = Number(item.quantity) || 0;
  const baseUnit = item.baseUnitName
    ? escapeHtml(item.baseUnitName)
    : "units";
  if (item.enteredQuantity != null && item.enteredUnitName) {
    return [
      `${Number(item.enteredQuantity)} ${escapeHtml(item.enteredUnitName)}`,
      `<span class="muted">= ${baseQty} ${baseUnit}</span>`,
    ].join(" ");
  }
  return `${baseQty} ${baseUnit}`;
}

function unitPriceCell(item: PurchaseOrderDocumentItem): string {
  if (item.enteredUnitPrice != null && item.enteredUnitName) {
    return [
      formatMoney(item.enteredUnitPrice, null),
      `<span class="muted">${formatMoney(item.unitCost, null)}/base</span>`,
    ].join(" ");
  }
  return formatMoney(item.unitCost, null);
}

export function renderPurchaseOrderHtml(
  input: PurchaseOrderRenderInput,
): { html: string } {
  const { purchase, items, branding } = input;
  const generatedAt = input.generatedAt ?? new Date();
  const poNumber = escapeHtml(purchase.purchaseOrderNumber);
  const businessName = escapeHtml(branding.name || "");
  const statusLabel =
    STATUS_LABELS[purchase.status] ?? escapeHtml(purchase.status);

  const contactLines = [
    branding.address ? escapeHtml(branding.address) : null,
    [branding.phone, branding.email]
      .filter(Boolean)
      .map((v) => escapeHtml(String(v)))
      .join(" · ") || null,
    branding.website ? escapeHtml(branding.website) : null,
    branding.vatBin ? `VAT/BIN: ${escapeHtml(branding.vatBin)}` : null,
  ].filter(Boolean) as string[];

  const supplierLines = [
    purchase.supplierName ? escapeHtml(purchase.supplierName) : "No supplier",
    purchase.supplierPhone ? escapeHtml(purchase.supplierPhone) : null,
    purchase.supplierEmail ? escapeHtml(purchase.supplierEmail) : null,
    purchase.supplierAddress ? escapeHtml(purchase.supplierAddress) : null,
  ].filter(Boolean) as string[];

  const itemRows = items
    .map(
      (item, index) => `
        <tr>
          <td class="num">${index + 1}</td>
          <td>
            <div class="item-name">${escapeHtml(item.productName)}</div>
            ${
              item.variantName && item.variantName !== item.productName
                ? `<div class="muted">${escapeHtml(item.variantName)}</div>`
                : ""
            }
            ${item.variantSku ? `<div class="muted">SKU: ${escapeHtml(item.variantSku)}</div>` : ""}
          </td>
          <td class="right">${quantityCell(item)}</td>
          <td class="right">${unitPriceCell(item)}</td>
          <td class="right">${formatMoney(item.discount, null)}</td>
          <td class="right">${formatMoney(item.tax, null)}</td>
          <td class="right strong">${formatMoney(item.total, null)}</td>
        </tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${poNumber}</title>
<style>
  /* A4 print document — mirrors the invoice conventions (print-friendly,
     Bengali-capable font stack for supplier/product names). */
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Segoe UI", "Noto Sans Bengali", "Kalpurush", Arial, sans-serif;
    font-size: 13px;
    color: #1f2937;
  }
  .doc { padding: 8px 4px; }
  .header { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; }
  .brand { display: flex; gap: 14px; align-items: flex-start; }
  .brand img { max-width: 64px; max-height: 64px; object-fit: contain; }
  .brand-name { font-size: 19px; font-weight: 700; margin: 0 0 4px; }
  .contact { margin: 0; color: #6b7280; font-size: 12px; line-height: 1.5; }
  .doc-title { text-align: right; }
  .doc-title h1 { font-size: 21px; letter-spacing: 1px; margin: 0 0 6px; }
  .po-number { font-size: 15px; font-weight: 700; color: #111827; }
  .doc-meta { margin-top: 6px; color: #6b7280; font-size: 12px; line-height: 1.5; }
  .revision-chip {
    display: inline-block; margin-top: 6px; padding: 2px 10px;
    border: 1px solid #d1d5db; border-radius: 999px; font-size: 11px; color: #4b5563;
  }
  .parties { display: flex; gap: 16px; margin-top: 18px; }
  .party { flex: 1; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 12px; }
  .party h3 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.6px; color: #6b7280; }
  .party p { margin: 0; line-height: 1.55; }
  .status-chip {
    display: inline-block; padding: 2px 10px; border-radius: 999px;
    background: #eef2ff; color: #3730a3; font-size: 12px; font-weight: 600;
  }
  table.items { width: 100%; border-collapse: collapse; margin-top: 18px; }
  table.items th {
    background: #f3f4f6; text-align: right; font-size: 11px; text-transform: uppercase;
    letter-spacing: 0.5px; color: #4b5563; padding: 8px 10px; border-bottom: 1px solid #e5e7eb;
  }
  table.items th:nth-child(1), table.items td:nth-child(1) { text-align: center; width: 28px; }
  table.items th:nth-child(2), table.items td:nth-child(2) { text-align: left; }
  table.items td { padding: 8px 10px; border-bottom: 1px solid #f3f4f6; vertical-align: top; text-align: right; }
  .item-name { font-weight: 600; }
  .muted { color: #6b7280; font-size: 11px; display: block; }
  td .muted { display: block; }
  span.muted { display: block; }
  .right { text-align: right; }
  .num { text-align: center; }
  .strong { font-weight: 600; }
  .totals { margin-top: 14px; margin-left: auto; width: 46%; }
  .totals .row { display: flex; justify-content: space-between; padding: 5px 10px; }
  .totals .row.grand { border-top: 2px solid #111827; font-weight: 700; font-size: 15px; padding-top: 8px; }
  .totals .label { color: #4b5563; }
  .notes { margin-top: 18px; }
  .notes h3, .terms h3 { margin: 0 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; color: #6b7280; }
  .signatures { display: flex; gap: 40px; margin-top: 46px; page-break-inside: avoid; }
  .signature { flex: 1; text-align: center; color: #4b5563; font-size: 12px; }
  .signature .line { border-top: 1px solid #9ca3af; margin-bottom: 6px; }
  .doc-footer {
    margin-top: 28px; padding-top: 8px; border-top: 1px solid #e5e7eb;
    color: #9ca3af; font-size: 10.5px; text-align: center;
  }
</style>
</head>
<body>
  <div class="doc">
    <div class="header">
      <div class="brand">
        ${branding.logoUrl ? `<img src="${escapeAttr(branding.logoUrl)}" alt="logo" />` : ""}
        <div>
          <p class="brand-name">${businessName}</p>
          ${contactLines.map((line) => `<p class="contact">${line}</p>`).join("")}
        </div>
      </div>
      <div class="doc-title">
        <h1>PURCHASE ORDER</h1>
        <div class="po-number">${poNumber}</div>
        <div class="doc-meta">
          Order date: ${formatDocumentDate(purchase.purchaseDate)}<br />
          Expected delivery: ${formatDocumentDate(purchase.expectedDeliveryDate)}<br />
          Status: ${escapeHtml(statusLabel)}
        </div>
        ${
          purchase.purchaseRevision > 1
            ? `<span class="revision-chip">Revision ${escapeHtml(String(purchase.purchaseRevision))}</span>`
            : ""
        }
      </div>
    </div>

    <div class="parties">
      <div class="party">
        <h3>Supplier</h3>
        ${supplierLines.map((line) => `<p>${line}</p>`).join("")}
      </div>
      <div class="party">
        <h3>Deliver to</h3>
        <p>${purchase.locationName ? escapeHtml(purchase.locationName) : "—"}</p>
        ${branding.tagline ? `<p class="muted">${escapeHtml(branding.tagline)}</p>` : ""}
      </div>
    </div>

    <table class="items">
      <thead>
        <tr>
          <th>#</th>
          <th>Item</th>
          <th>Quantity</th>
          <th>Unit price</th>
          <th>Discount</th>
          <th>Tax</th>
          <th>Line total</th>
        </tr>
      </thead>
      <tbody>
        ${itemRows || `<tr><td colspan="7" class="num muted">No line items</td></tr>`}
      </tbody>
    </table>

    <div class="totals">
      <div class="row"><span class="label">Items subtotal</span><span>${formatMoney(purchase.subtotal, null)}</span></div>
      <div class="row"><span class="label">Order discount</span><span>−${formatMoney(purchase.discount, null)}</span></div>
      <div class="row"><span class="label">Order tax</span><span>${formatMoney(purchase.tax, null)}</span></div>
      <div class="row"><span class="label">Shipping</span><span>${formatMoney(purchase.shippingCost, null)}</span></div>
      <div class="row grand"><span class="label">Grand total</span><span>${formatMoney(purchase.totalAmount, branding.currency)}</span></div>
    </div>

    ${
      purchase.notes
        ? `<div class="notes"><h3>Notes</h3><p>${escapeHtml(purchase.notes)}</p></div>`
        : ""
    }

    <div class="signatures">
      <div class="signature">
        <div class="line"></div>
        For ${businessName || "the business"}<br />Authorized signature
      </div>
      <div class="signature">
        <div class="line"></div>
        Supplier acceptance<br />Signature / Date
      </div>
    </div>

    <div class="doc-footer">
      ${businessName ? `${businessName} · ` : ""}Generated ${formatDocumentDate(generatedAt)} via ezPos
    </div>
  </div>
</body>
</html>`;

  return { html };
}
