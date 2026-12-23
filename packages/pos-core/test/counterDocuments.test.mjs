import { test } from "node:test";
import assert from "node:assert/strict";
import { blankReceiptSearch, receiptQuery, currentDocument, documentHtml, counterDocument } from "../dist/index.js";

const base = {
  id: 32, business: "দোকান", currency: "BDT", customer: { phone: "PRIVATE" },
  discount: 5, vat: 3, deliveryFee: 2, total: 55,
};
const quote = {
  ...base, number: "QT-32", status: "accepted", version: "v1",
  items: [{name: "[duo × 2] Mug", quantity: 1, price: 50, total: 50}],
  charges: [{label: "Packing", amount: 5}], notes: "A&B <script>alert(1)</script>\nNew\u001b",
};
const receipt = {
  ...base, invoice: "INV-32", date: "2026-12-20T00:00:00Z", status: "completed",
  items: [{name: "Mug", quantity: 1, unit: "duo", unitPrice: 50, total: 50, serials: ["A1", "A2"]}],
  charges: 5, payments: [{method: "bangla_qr", amount: 55, reference: "PRIVATE"}],
  change: 0, due: 0, refunded: 10,
};

test("counter copies retain fees, pack details and totals without customer or payment references", () => {
  const text = counterDocument(receipt);
  assert.match(text, /1 duo × 50.00 = 50.00\nSerials · A1, A2/);
  assert.match(text, /Charges 5.00\nDelivery 2.00\nTotal BDT 55.00\nbangla qr 55.00/);
  assert.match(text, /Refunded 10.00/);
  const draft = counterDocument(quote);
  assert.match(draft, /This is not a payment receipt/);
  assert.match(draft, /Packing 5.00/);
  assert.doesNotMatch(text + draft, /PRIVATE|\u001b|\nNew/);
  const html = documentHtml(draft);
  assert.match(html, /দোকান/);
  assert.match(html, /A&#38;B &#60;script&#62;/);
  assert.doesNotMatch(html, /<script/);
});

test("each copy requires a fresh, authorized, unchanged receipt or quotation", async () => {
  for (const [doc, action] of [[quote, "detail"], [receipt, "receipt"]]) {
    const result = await currentDocument(async request => {
      assert.deepEqual(request, {action, id: 32});
      return structuredClone(doc);
    }, doc);
    assert.equal(result, counterDocument(doc));
    await assert.rejects(currentDocument(async () => { throw Error("denied"); }, doc), /denied/);
    await assert.rejects(currentDocument(async () => ({...doc, id: 42}), doc), /changed/);
  }
  await assert.rejects(currentDocument(async () => ({...quote, version: "v2"}), quote), /changed/);
  await assert.rejects(currentDocument(async () => ({...receipt, refunded: 15}), receipt), /changed/);
});

test("receipt pagination preserves invoice, shop days and refund status", () => {
  assert.deepEqual(receiptQuery(blankReceiptSearch), {action:"receipts", search:"", before:undefined});
  const q = {search:"  INV  ", from:"2024-02-29", to:"2024-02-29", refund:"partial"};
  assert.deepEqual(receiptQuery(q, 7), {...q, action:"receipts", search:"INV", before:7});
  for (const from of ["2024-03-01", "2023-02-29", "2024-02-9", "invalid"]) {
    assert.throws(() => receiptQuery({...q, from}));
  }
});
