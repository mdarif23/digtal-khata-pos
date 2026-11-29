import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildEmailBodies,
  buildPurchaseEmailDraftContent,
} from "./email.send.js";

/**
 * Unit tests for the PO email draft/body builders (Phase P3). Pure —
 * runs in plain `npm test`.
 */

describe("buildPurchaseEmailDraftContent", () => {
  it("follows the master-prompt email template", () => {
    const { subject, message } = buildPurchaseEmailDraftContent({
      businessName: "Acme Traders",
      supplierName: "Rahim & Sons",
      purchaseOrderNumber: "PO-2026-000042",
      itemCount: 3,
      totalAmount: "12266.17",
      currency: "BDT",
      expectedDeliveryDate: null,
    });
    assert.equal(subject, "Purchase Order PO-2026-000042 - Acme Traders");
    assert.match(message, /Dear Rahim & Sons,/);
    assert.match(message, /Please find attached our purchase order PO-2026-000042\./);
    assert.match(message, /Kindly review the requested products, quantities, and prices/);
    assert.match(message, /Thank you,\nAcme Traders/);
  });
});

describe("buildEmailBodies", () => {
  it("escapes the user message in the HTML body and keeps the text fallback", () => {
    const { html, text } = buildEmailBodies(
      "Hello <b>supplier</b>\nPrice: 100 < 200 & fine",
    );
    assert.ok(!html.includes("<b>supplier</b>"));
    assert.match(html, /&lt;b&gt;supplier&lt;\/b&gt;/);
    assert.match(html, /100 &lt; 200 &amp; fine/);
    assert.equal(text, "Hello <b>supplier</b>\nPrice: 100 < 200 & fine");
  });

  it("splits non-empty lines into paragraphs", () => {
    const { html } = buildEmailBodies("line one\n\nline two");
    assert.match(html, /<p[^>]*>line one<\/p>/);
    assert.match(html, /<p[^>]*>line two<\/p>/);
    assert.ok(!html.includes("<p></p>"));
  });
});
