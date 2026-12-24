import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildEmailBodies,
} from "./email.send.js";
import { resolvePoEmailSubject } from "./poTemplates.js";

/**
 * Unit tests for the PO email draft/body builders (Phase P3). Pure —
 * runs in plain `npm test`.
 */

describe("resolvePoEmailSubject", () => {
  it("renders the Bangla subject with po number and business", () => {
    assert.equal(
      resolvePoEmailSubject({
        po_number: "PO-2026-000042",
        business_name: "Acme Traders",
      }),
      "ক্রয়াদেশ PO-2026-000042 - Acme Traders",
    );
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
