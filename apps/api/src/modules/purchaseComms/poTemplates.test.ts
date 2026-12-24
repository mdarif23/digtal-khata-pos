import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILT_IN_PO_EMAIL_BN,
  BUILT_IN_PO_EMAIL_SUBJECT_BN,
  BUILT_IN_PO_WHATSAPP_BN,
  PO_TEMPLATE_VARIABLES,
  substituteTemplateVars,
} from "./poTemplates.js";

/**
 * Unit tests for the default PO message templates (Bangla-first, owner
 * decision). Pure — runs in plain `npm test`.
 */

describe("substituteTemplateVars", () => {
  it("replaces known variables and leaves unknown ones intact", () => {
    const out = substituteTemplateVars(
      "নম্বর: {{po_number}} / {{unknown_var}} / {{business_name}}",
      { po_number: "PO-2026-000042", business_name: "Acme Traders" },
    );
    assert.match(out, /নম্বর: PO-2026-000042/);
    assert.match(out, /\{\{unknown_var\}\}/, "unknown var preserved");
    assert.match(out, /\/ Acme Traders$/);
  });

  it("stringifies numeric variables", () => {
    assert.equal(
      substituteTemplateVars("পণ্য: {{item_count}} আইটেম", { item_count: 3 }),
      "পণ্য: 3 আইটেম",
    );
  });
});

describe("built-in Bangla templates", () => {
  const vars = {
    supplier_name: "রহিম এন্ড সন্স",
    po_number: "PO-2026-000042",
    business_name: "একমি ট্রেডার্স",
    total_amount: "৳12,266.17",
    item_count: 2,
    expected_delivery: "1 Dec 2026",
    items_list:
      "1. Rod (ROD-1) — 60 Pcs × ৳100.00 = ৳6,000.00\n2. Cement — 10 Bag × ৳500.00 = ৳5,000.00",
  };

  it("WhatsApp body renders every variable with Bangla labels", () => {
    const out = substituteTemplateVars(BUILT_IN_PO_WHATSAPP_BN, vars);
    assert.match(out, /আসসালামু আলাইকুম রহিম এন্ড সন্স,/);
    assert.match(out, /ক্রয়াদেশ নম্বর: PO-2026-000042/);
    assert.match(out, /সর্বমোট: ৳12,266\.17/);
    assert.match(out, /পণ্য তালিকা:/);
    assert.match(out, /1\. Rod \(ROD-1\)/);
    assert.match(out, /সর্বমোট: ৳12,266\.17 \(2 আইটেম\)/);
    assert.match(out, /ধন্যবাদ,\nএকমি ট্রেডার্স/);
    assert.ok(!out.includes("{{"), "no unsubstituted variables remain");
  });

  it("email body mentions the attached PDF and renders the variables", () => {
    const out = substituteTemplateVars(BUILT_IN_PO_EMAIL_BN, vars);
    assert.match(out, /প্রিয় রহিম এন্ড সন্স,/);
    assert.match(out, /PDF সংযুক্ত আছে/);
    assert.match(out, /PO-2026-000042/);
    assert.match(out, /পণ্য তালিকা:/);
    assert.match(out, /2\. Cement/);
    assert.ok(!out.includes("{{"));
  });

  it("email subject substitutes po number and business", () => {
    const subject = substituteTemplateVars(BUILT_IN_PO_EMAIL_SUBJECT_BN, vars);
    assert.equal(subject, "ক্রয়াদেশ PO-2026-000042 - একমি ট্রেডার্স");
  });

  it("exposes exactly the documented variable list", () => {
    assert.deepEqual([...PO_TEMPLATE_VARIABLES].sort(), [
      "business_name",
      "expected_delivery",
      "item_count",
      "items_list",
      "po_number",
      "supplier_name",
      "total_amount",
    ]);
  });
});
