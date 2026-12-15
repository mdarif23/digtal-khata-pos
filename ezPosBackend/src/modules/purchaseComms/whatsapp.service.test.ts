import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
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

