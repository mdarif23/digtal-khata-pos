import test from "node:test";
import assert from "node:assert/strict";
import { keyboardScan } from "../src/platform/register/keyboardScan.ts";
import { registerLookup } from "../src/platform/register/lookup.ts";
import { registerTenders } from "../src/platform/register/tenders.ts";
import { addScanned, journal, printCashCopy, receiptText } from "../src/platform/cash.ts";
import { open } from "./allowance-fixture.mjs";

const product = {
  id: 21, name: "Combo widget", sku: "EZ", unit: "pc", price: 100,
  packs: [], tracking: "none", barcode: "50381241",
  scan: { unitId: null, factor: 1, weighted: false, quantity: 1 },
};
const quote = { key: "private-id", value: "basket", signature: "private-proof", total: 100 };
const receipt = {
  key: quote.key, business: "Demo", currency: "BDT", invoice: "INV-H09",
  date: "2026-12-26T10:00:00Z", total: 100, cash: 110, change: 10, vat: 0, discount: 0,
  items: [{ name: product.name, quantity: 1, unit: "pc", total: 100 }],
};

test("a canceled input ignores late Enter, and a new input can deliberately repeat a code", () => {
  const input = keyboardScan("product");
  input.cancel();
  assert.equal(input.submit(product.barcode), undefined);
  for (let i = 0; i < 2; i++) {
    const next = keyboardScan("product");
    assert.equal(next.submit("000123"), "000123");
    assert.equal(next.submit("000123"), undefined);
  }
});

test("blank, control, multiple and overlong codes never turn into valid prefixes", () => {
  for (const [target, limit] of [["product", 120], ["tracking", 100]]) {
    const code = "1".repeat(limit);
    assert.equal(keyboardScan(target).submit(code), code);
    const max = keyboardScan(target).maxLength;
    for (const raw of ["", " ", "01\t2", "1\r\n2", "1\u00002", "a\u202eb", (code + "23").slice(0, max)]) {
      const input = keyboardScan(target);
      assert.equal(input.submit(raw), null);
      assert.equal(input.submit("01"), undefined);
    }
  }
});

test("exact encoded barcode and tracked stock stay on their respective lookup routes", async () => {
  const calls = [];
  const lookup = registerLookup(async (...args) => calls.push(args), () => true);
  await lookup.catalog(keyboardScan("product").submit("00+7/#"), true);
  await lookup.tracking(21, "serial", keyboardScan("tracking").submit("00-S/4"), 0);
  assert.deepEqual(calls, [
    ["catalog?scan=00%2B7%2F%23&after=0&tracked=1"],
    ["tracking", { variantId: 21, kind: "serial", q: "00-S/4", after: 0 }],
  ]);
  assert.throws(() => addScanned([], { ...product, tracking: "serial" }));
});

test("one Enter, explicit add, one cash payment and a marked receipt copy in simulated checkout", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "register");
  const paths = [];
  const request = async (path, body) => {
    paths.push(path);
    if (path === "catalog?scan=50381241&after=0") return { items: [product], more: false };
    if (path === "quote") {
      assert.deepEqual(body.items, [{ variantId: 21, quantity: 1, uomConversionId: null }]);
      return quote;
    }
    assert.equal(path, "pay");
    assert.equal(cash.state().cash, 110);
    return receipt;
  };
  const lookup = registerLookup(request, () => false);
  const tender = registerTenders(request, cash, () => {}, () => {});
  const scan = keyboardScan("product");
  const pending = lookup.catalog(scan.submit(product.barcode), true);
  assert.equal(scan.submit(product.barcode), undefined);
  const result = await pending;
  assert.deepEqual(paths, ["catalog?scan=50381241&after=0"]);
  assert.equal(cash.state(), null);
  const rows = addScanned([], result.items[0]);
  const paid = await tender.charge(await tender.quote(1, null, rows), 110);
  const jobs = [];
  await printCashCopy(paid, cash.recent, false, async job => jobs.push(job));
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].html, /CASH RECEIPT COPY.*INV-H09.*Combo widget 1 pc.*Total  BDT 100.00.*Change  10.00/s);
  assert.match(jobs[0].html, /max-width:80mm/);
  assert.doesNotMatch(jobs[0].html, /private-/);
  assert.deepEqual(paths, ["catalog?scan=50381241&after=0", "quote", "pay"]);
  assert.deepEqual(cash.recent(), [receipt]);
  assert.equal(cash.state(), null);
});

test("pending, foreign and changed receipts cannot start printing", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "register");
  cash.freeze(quote, 110);
  await assert.rejects(printCashCopy(receipt, cash.recent, false, assert.fail), /Reopen/);
  cash.confirm(receipt);
  await assert.rejects(printCashCopy(receipt, journal(sqlite, "other").recent, false, assert.fail), /Reopen/);
  await assert.rejects(printCashCopy({ ...receipt, total: 90 }, cash.recent, false, assert.fail), /Reopen/);
});

test("older receipts without business metadata stay readable without inventing a currency", async () => {
  const old = { ...receipt, business: undefined, currency: undefined };
  assert.match(receiptText(old, false), /^ezPos\nINV-H09.*Total  100.00/s);
  await assert.rejects(printCashCopy(old, () => [old], false, assert.fail), /Incomplete receipt/);
});

test("Bangla receipt escapes markup and a lost print response never retries or changes the journal", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "register");
  cash.freeze(quote, 110);
  const saved = { ...receipt, business: "দোকান\n<script>alert(1)</script> & \u001bp" };
  cash.confirm(saved);
  const jobs = [];
  await assert.rejects(printCashCopy(saved, cash.recent, true, async job => {
    jobs.push(job);
    throw Error("lost response");
  }), /প্রিন্ট নিশ্চিত হয়নি/);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].html, /নগদ রসিদের কপি.*দোকান &#60;script.*মোট  BDT 100.00/s);
  assert.doesNotMatch(jobs[0].html, /<script|\u001b/);
  assert.deepEqual(cash.recent(), [saved]);
  assert.equal(cash.state(), null);
});
