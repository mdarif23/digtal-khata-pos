import test from "node:test";
import assert from "node:assert/strict";
import { productScan } from "../src/platform/register/productScan.ts";
import { addScanned } from "../src/platform/cash.ts";
import { reconcile } from "../src/platform/allowances.ts";
import { phoneCounter } from "../src/platform/counter.ts";
import { registerLookup } from "../src/platform/register/lookup.ts";
import { open, basket, ticket, receipt } from "./allowance-fixture.mjs";
import { snapshotPending } from "./recovery-fixture.mjs";

const pen = { type: "ean13", data: "4006381333931" };
const crayons = { type: "upc_a", data: "071662000240" };
const tea = { type: "ean8", data: "50381241" };

test("two valid but different pen misreads never trigger a lookup", () => {
  const session = productScan();
  assert.equal(session.read({ ...pen, data: "3040485333931" }, 0), "wait");
  assert.equal(session.read({ ...pen, data: "4006367666466" }, 500), "changed");
  assert.equal(session.read(pen, 1000), "changed");
  assert.equal(session.read(pen, 1500), "accepted");
  assert.equal(session.read(pen, 2500), "ignored");
});

test("checks retail digits by symbology and preserves internal product codes", () => {
  for (const frame of [
    pen, tea, crayons, { type: "ean8", data: "02592299" },
    { type: "itf14", data: "10012345000017" },
    ...["04252614", "01234505", "01234523", "01234531", "01234543", "01234558"]
      .map(data => ({ type: "upc_e", data })),
  ]) {
    const scan = productScan();
    const bad = frame.data.slice(0, -1) + ((Number(frame.data.at(-1)) + 1) % 10);
    assert.equal(scan.read({ ...frame, data: bad }, 0), "invalid", bad);
    assert.equal(scan.read(frame, 200), "wait", frame.data);
    assert.equal(scan.read(frame, 700), "accepted", frame.data);
  }
  for (const type of ["code128", "code39"]) {
    const scan = productScan();
    const frame = { type, data: "00001234" };
    assert.equal(scan.read(frame, 10), "wait");
    assert.equal(scan.read(frame, 530), "accepted");
  }
});

test("an invalid intervening read clears the candidate and never submits it", () => {
  for (const bad of [
    { ...crayons, data: "71662000240" }, { ...pen, data: "400638133393X" },
    { ...tea, data: "50381241 " }, { type: "qr", data: "50381241" },
    { type: "upc_e", data: "21234505" }, { type: "code128", data: "a\nb" },
    { type: "code39", data: " ".repeat(12) }, { type: "code128", data: "a".repeat(121) },
  ]) {
    const scan = productScan();
    assert.equal(scan.read(tea, 0), "wait");
    assert.equal(scan.read(bad, 400), "invalid");
    assert.equal(scan.read(tea, 600), "wait");
  }
});

test("bursts, format changes, long pauses, backgrounding and cancellation", () => {
  const scan = productScan();
  assert.equal(scan.read(tea, 0), "wait");
  assert.equal(scan.read(tea, 5), "wait");
  assert.equal(scan.read({ ...tea, type: "code128" }, 300), "changed");
  assert.equal(scan.read(tea, 600), "changed");
  assert.equal(scan.read(tea, 3600), "wait");
  scan.reset();
  assert.equal(scan.read(tea, 4000), "wait");
  scan.cancel();
  scan.reset();
  assert.equal(scan.read(tea, 4500), "ignored");
  const next = productScan();
  for (let ms = 0; ms < 160; ms += 10) assert.equal(next.read(tea, ms), "wait");
  assert.equal(next.read(tea, 160), "accepted");
  next.reset();
  assert.equal(next.read(crayons, 660), "ignored");
});

function scanOnce(frame, lookup) {
  const scan = productScan();
  for (let i = 0; i < 100; i++) {
    if (scan.read(frame, i * 100) === "accepted") lookup(frame.data);
  }
}

const item = {
  id: 1, name: "Tea", sku: "T", barcode: tea.data, unit: "pc", price: 50,
  tracking: "none", packs: [],
  scan: { unitId: null, factor: 1, quantity: 1, weighted: false },
};

test("the exact catalog route retains zeroes and an intentional rescan can add again", async () => {
  let rows = [];
  const requests = [];
  const api = registerLookup(async path => {
    requests.push(path);
    return { items: path === "catalog?scan=50381241&after=0" ? [item] : [], more: false };
  }, () => false);
  async function add(frame) {
    const reads = [];
    scanOnce(frame, code => reads.push(api.catalog(code, true)));
    assert.equal(reads.length, 1);
    const { items } = await reads[0];
    if (items.length === 1) rows = addScanned(rows, items[0]);
  }
  await add(tea);
  await add({ type: "ean8", data: "02592299" });
  assert.equal(rows[0].quantity, 1);
  await add(tea);
  assert.deepEqual(requests, [
    "catalog?scan=50381241&after=0",
    "catalog?scan=02592299&after=0",
    "catalog?scan=50381241&after=0",
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, 2);
});

test("a burst creates one paired-counter event and retry preserves its identity", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const requests = [];
  let events = 0;
  const counter = phoneCounter(sqlite, "test", () => String(++events), async op => {
    if (op.action === "pair") return { id: "test", terminal: 4 };
    requests.push(op);
    if (requests.length === 1) throw Error("lost response");
    return { id: op.id, event: op.event, label: "Crayola", quantity: 1 };
  }, () => false);
  await counter.pair("ezpos-scan-v1:" + "1".repeat(48));
  const sends = [];
  scanOnce(crayons, code => sends.push(counter.scan(code)));
  assert.equal(sends.length, 1);
  await assert.rejects(sends[0], /lost response/);
  assert.equal(counter.read().pending.barcode, "071662000240");
  await counter.retry();
  await assert.rejects(counter.retry());
  assert.equal(events, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(counter.read().last, "Crayola × 1");
});

test("one scanned item survives an offline SQLite restart and lost upload response", async t => {
  let rows = [];
  scanOnce(tea, () => { rows = addScanned(rows, item); });
  const order = { ...basket, items: rows.map(({ variantId, quantity }) => ({ variantId, quantity })) };
  assert.deepEqual(order.items, [{ variantId: 1, quantity: 1 }]);
  const payment = { key: order.key, at: receipt.at, cash: receipt.cash };
  const local = await snapshotPending(t, order, ticket, payment);
  const accepted = new Map();
  const calls = [];
  const sync = () => reconcile(local, async () => assert.fail(), async (route, body) => {
    calls.push(route);
    if (route === "upload") {
      assert.deepEqual(body, payment);
      if (calls.length === 1) throw Error("disconnected");
      if (!accepted.has(body.key)) {
        accepted.set(body.key, receipt);
        throw Error("lost response");
      }
      return accepted.get(body.key);
    }
    assert.equal(body.saleId, receipt.saleId);
    return { key: body.key, saleId: receipt.saleId, state: "confirmed" };
  }, () => false);
  await assert.rejects(sync(), /disconnected/);
  await assert.rejects(sync(), /lost response/);
  assert.equal(local.list()[0].state, "pending");
  await sync();
  await sync();
  assert.equal(local.list()[0].state, "confirmed");
  assert.equal(accepted.size, 1);
  assert.deepEqual(calls, ["upload", "upload", "upload", "resolve"]);
});
