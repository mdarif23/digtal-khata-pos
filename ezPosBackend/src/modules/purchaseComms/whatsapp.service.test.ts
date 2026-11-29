import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildWhatsAppDraftMessage,
  buildWhatsAppUrl,
  normalizeWhatsAppNumber,
} from "./whatsapp.service.js";

/**
 * Unit tests for the WhatsApp Click-to-Chat helpers (Phase P2). Pure
 * functions — no DB, run in plain `npm test`.
 */

describe("normalizeWhatsAppNumber", () => {
  it("normalizes Bangladeshi national numbers", () => {
    assert.equal(normalizeWhatsAppNumber("01712345678"), "8801712345678");
    assert.equal(normalizeWhatsAppNumber("01823456789"), "8801823456789");
  });

  it("normalizes +880 / 880 prefixed numbers", () => {
    assert.equal(normalizeWhatsAppNumber("+8801712345678"), "8801712345678");
    assert.equal(normalizeWhatsAppNumber("8801712345678"), "8801712345678");
    assert.equal(normalizeWhatsAppNumber("+880 1712 345 678"), "8801712345678");
  });

  it("accepts international E.164 numbers for foreign suppliers", () => {
    assert.equal(normalizeWhatsAppNumber("+447911123456"), "447911123456");
    assert.equal(normalizeWhatsAppNumber("+919876543210"), "919876543210");
    assert.equal(normalizeWhatsAppNumber("+966512345678"), "966512345678");
  });

  it("rejects implausible numbers", () => {
    assert.equal(normalizeWhatsAppNumber("12345"), null);
    assert.equal(normalizeWhatsAppNumber("0112345678"), null); // not a BD mobile prefix
    assert.equal(normalizeWhatsAppNumber("8801112345678"), null); // invalid BD mobile
    assert.equal(normalizeWhatsAppNumber("abcd"), null);
    assert.equal(normalizeWhatsAppNumber(""), null);
    assert.equal(normalizeWhatsAppNumber(null), null);
    assert.equal(normalizeWhatsAppNumber(undefined), null);
  });
});

describe("buildWhatsAppUrl", () => {
  it("URL-encodes the message into the wa.me deep link", () => {
    const url = buildWhatsAppUrl("8801712345678", "Hello\nLine 2 & more");
    assert.ok(url.startsWith("https://wa.me/8801712345678?text="));
    assert.ok(url.includes(encodeURIComponent("Hello\nLine 2 & more")));
  });
});

describe("buildWhatsAppDraftMessage", () => {
  const base = {
    businessName: "Acme Traders",
    supplierName: "Rahim & Sons",
    purchaseOrderNumber: "PO-2026-000042",
    totalAmount: "12266.17",
    currency: "BDT",
    itemCount: 3,
    expectedDeliveryDate: "2026-12-01",
  };

  it("follows the master-prompt template with the verified PO data", () => {
    const message = buildWhatsAppDraftMessage(base);
    assert.match(message, /Hello Rahim & Sons,/);
    assert.match(message, /Purchase Order: PO-2026-000042/);
    assert.match(message, /Business: Acme Traders/);
    assert.match(message, new RegExp(`Total Amount: ৳${(12266.17).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`));
    assert.match(message, /Items: 3/);
    assert.match(message, new RegExp(`Expected Delivery: ${(new Date("2026-12-01")).toLocaleDateString("en-GB", { dateStyle: "medium" })}`));
    assert.match(message, /Please review the purchase order and confirm availability/);
    assert.match(message, /Thank you,\nAcme Traders/);
  });

  it("falls back gracefully without a supplier or expected date", () => {
    const message = buildWhatsAppDraftMessage({
      ...base,
      supplierName: null,
      expectedDeliveryDate: null,
    });
    assert.match(message, /^Hello,/);
    assert.match(message, /Expected Delivery: Not specified/);
  });
});
