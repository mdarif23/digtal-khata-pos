import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderPurchaseOrderHtml } from "./purchaseOrderHtml.js";
import { formatDocumentDate, formatMoney } from "./docFormat.js";
import type { DocumentBranding } from "../documentSettings/documentSettings.service.js";

/**
 * Unit tests for the purchase order document renderer (Phase P1). The
 * renderer is pure — no DB, runs in plain `npm test`. The financial
 * figures must be rendered VERBATIM (stored header values, no
 * recalculation) and every dynamic string must be escaped.
 */

const branding: DocumentBranding = {
  name: "Acme <Traders>",
  phone: "+8801711000000",
  email: "sales@acme.test",
  address: "12/3 Bashundhara, Dhaka",
  website: null,
  vatBin: "BIN-123456",
  tagline: null,
  logoUrl: null,
  currency: "BDT",
};

function buildInput(overrides: {
  purchase?: Partial<Parameters<typeof renderPurchaseOrderHtml>[0]["purchase"]>;
  items?: Parameters<typeof renderPurchaseOrderHtml>[0]["items"];
  branding?: Partial<DocumentBranding>;
}) {
  return {
    purchase: {
      purchaseOrderNumber: "PO-2026-000042",
      purchaseDate: "2026-11-20T00:00:00.000Z",
      expectedDeliveryDate: "2026-12-01",
      status: "ordered",
      notes: "Deliver before 5pm <b>urgent</b>",
      subtotal: "12345.67",
      discount: "500",
      tax: "120.5",
      shippingCost: "300",
      totalAmount: 12266.17,
      purchaseRevision: 1,
      supplierName: "Rahim & Sons <supplier@example.test>",
      supplierPhone: "01711000000",
      supplierEmail: null,
      supplierAddress: null,
      locationName: "Main Store",
      ...overrides.purchase,
    },
    items:
      overrides.items ??
      [
        {
          productName: 'Cement "50kg" <premium>',
          variantName: "Cement 50kg",
          variantSku: "CEM-50",
          quantity: 120,
          baseUnitName: "Pcs",
          unitCost: 100.5,
          discount: 0,
          tax: 0,
          total: 12060,
        },
        {
          productName: "Rods",
          variantName: null,
          variantSku: null,
          quantity: 60,
          baseUnitName: "Pcs",
          unitCost: 10,
          discount: "5",
          tax: "2.5",
          total: 597.5,
          enteredQuantity: 5,
          enteredUnitPrice: 120,
          enteredUnitName: "Box",
        },
      ],
    branding: { ...branding, ...overrides.branding },
  };
}

describe("purchaseOrderHtml renderer", () => {
  it("renders the PO identity, business branding and status", () => {
    const { html } = renderPurchaseOrderHtml(buildInput({}));
    assert.match(html, /PURCHASE ORDER/);
    assert.match(html, /PO-2026-000042/);
    assert.match(html, /Acme &lt;Traders&gt;/);
    assert.match(html, /BIN-123456/);
    assert.match(html, /Order date: /);
    assert.match(html, /Status: Ordered/);
  });

  it("renders stored financial values VERBATIM — never recalculated", () => {
    const { html } = renderPurchaseOrderHtml(buildInput({}));
    // Header figures come straight from the stored columns (string-typed
    // numeric columns included) — asserted through the same formatter the
    // renderer uses so the test stays locale-independent.
    assert.match(html, new RegExp(formatMoney("12345.67", null)));
    assert.match(html, new RegExp(`−${formatMoney("500", null)}`));
    assert.match(html, new RegExp(formatMoney("120.5", null)));
    assert.match(html, new RegExp(formatMoney("300", null)));
    assert.match(html, new RegExp(formatMoney(12266.17, "BDT")));
    // Line total is the DB-generated column value, not qty*price recomputed.
    assert.match(html, new RegExp(formatMoney(12060, null)));
  });

  it("escapes untrusted text everywhere (supplier, product, notes)", () => {
    const { html } = renderPurchaseOrderHtml(buildInput({}));
    // No raw tag can break out of the document.
    assert.ok(!html.includes("<supplier@example.test>"));
    assert.ok(!html.includes("<b>urgent</b>"));
    assert.ok(!html.includes('<premium>'));
    // Escaped forms are present.
    assert.match(html, /Rahim &amp; Sons &lt;supplier@example\.test&gt;/);
    assert.match(html, /Deliver before 5pm &lt;b&gt;urgent&lt;\/b&gt;/);
    assert.match(html, /Cement &quot;50kg&quot; &lt;premium&gt;/);
  });

  it("shows entered packaging units as primary with base figures secondary", () => {
    const { html } = renderPurchaseOrderHtml(buildInput({}));
    // Box line: entered 5 Box @ 120 with base 60 Pcs @ 100.5 secondary.
    assert.match(html, /5 Box/);
    assert.match(html, /= 60 Pcs/);
    // Legacy base-ordered line: plain "120 Pcs".
    assert.match(html, /120 Pcs/);
  });

  it("shows the deliver-to location and expected delivery date", () => {
    const { html } = renderPurchaseOrderHtml(buildInput({}));
    assert.match(html, /Main Store/);
    assert.match(
      html,
      new RegExp(formatDocumentDate("2026-12-01")),
    );
  });

  it("uses an em dash for missing dates/location and omits the revision chip at revision 1", () => {
    const { html } = renderPurchaseOrderHtml(
      buildInput({
        purchase: {
          expectedDeliveryDate: null,
          locationName: null,
        },
      }),
    );
    assert.match(html, /Expected delivery: —/);
    assert.ok(!html.includes("Revision "));
  });

  it("shows a revision chip when the purchase is past revision 1", () => {
    const { html } = renderPurchaseOrderHtml(
      buildInput({ purchase: { purchaseRevision: 3 } }),
    );
    assert.match(html, /Revision 3/);
  });

  it("embeds the logo data URL when branding has one, and no img when it does not", () => {
    const withoutLogo = renderPurchaseOrderHtml(buildInput({})).html;
    assert.ok(!withoutLogo.includes("<img"));

    const logoUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const withLogo = renderPurchaseOrderHtml(
      buildInput({ branding: { logoUrl } }),
    ).html;
    assert.ok(withLogo.includes(`<img src="${logoUrl}"`));
  });

  it("renders one row per item with SKU and a fallback for empty purchases", () => {
    const { html } = renderPurchaseOrderHtml(buildInput({}));
    assert.match(html, /SKU: CEM-50/);
    const rows = html.match(/<tr>/g)?.length ?? 0;
    assert.equal(rows, 3); // 2 items + header row

    const empty = renderPurchaseOrderHtml(buildInput({ items: [] })).html;
    assert.match(empty, /No line items/);
  });
});
