import test from "node:test";
import assert from "node:assert/strict";
import { endHardwareSession, hardwareSession, registerHardware } from "../src/platform/register/hardware.ts";
import { registerTenders } from "../src/platform/register/tenders.ts";
import { journal } from "../src/platform/cash.ts";
import { open } from "./allowance-fixture.mjs";

const receipt = { key: "cash-1", invoice: "INV-1", cash: 110, total: 100, change: 10, items: [{ name: "Tea" }] };
const product = { id: 5, barcode: "0050381241" };
const result = { id: 11, type: "drawer_open", terminalId: 2, status: "completed" };

function mock(replies, current = () => true, saved = () => [receipt]) {
  const calls = [];
  const hardware = registerHardware(async (path, body) => {
    calls.push({ path, body });
    const response = replies.shift();
    if (response instanceof Error) throw response;
    return response;
  }, 2, () => "print-" + calls.length, current, saved, async () => {}, e => e.message === "forbidden");
  return { calls, hardware };
}

test("label faults are distinct from ambiguous outcomes and do not trigger a retry", async () => {
  for (const [status, queue, expected] of [
    ["failed", "offline", "label_offline"], ["failed", "unknown", "label_check"],
    ["failed", "attention", "label_check"], ["failed", "unavailable", "label_check"],
    ["unknown_outcome", "offline", "uncertain"],
  ]) {
    const { calls, hardware } = mock([{ ...result, type: "print_label", status, queue }]);
    assert.equal(await hardware.label(product), expected);
    assert.equal(calls.length, 1);
  }
});

test("one drawer request, read-only polls and a matching acknowledgement", async () => {
  const { calls, hardware } = mock([{ ...result, status: "pending" }, { ...result, status: "executing" }, result]);
  assert.equal(await hardware.drawer(receipt), "accepted");
  assert.deepEqual(calls, [
    { path: "hardware", body: { action: "drawer", key: "cash-1" } },
    { path: "hardware", body: { action: "status", id: 11 } },
    { path: "hardware", body: { action: "status", id: 11 } },
  ]);
});

test("returning to the same register never reactivates an old poll or saved drawer callback", async () => {
  const session = hardwareSession();
  const calls = [];
  const old = registerHardware(async (_, body) => {
    calls.push(body);
    return { ...result, status: "executing" };
  }, 2, () => "id", session, () => [receipt], async () => {
    endHardwareSession();
  });
  assert.equal(await old.drawer(receipt), "uncertain");
  const resumed = mock([result], hardwareSession());
  assert.equal(await old.drawer(receipt), "blocked");
  assert.equal(await old.label(product), "blocked");
  assert.equal(await old.receipt(receipt, true), "blocked");
  assert.deepEqual(calls, [{ action: "drawer", key: receipt.key }]);
  assert.equal(resumed.calls.length, 0);
  assert.equal(await resumed.hardware.drawer(receipt), "accepted");
});

test("a payment reply after suspension saves the receipt without authorizing late output", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "counter");
  const old = mock([], hardwareSession(), cash.recent);
  const tender = registerTenders(async () => {
    endHardwareSession();
    return receipt;
  }, cash, () => {}, () => undefined);
  const paid = await tender.charge({ key: receipt.key, total: 100, value: "signed", signature: "proof" }, 110);
  assert.equal(await old.hardware.drawer(paid), "blocked");
  assert.equal(old.calls.length, 0);
  assert.equal(cash.state(), null);
  assert.deepEqual(journal(sqlite, "counter").recent(), [receipt]);
  assert.throws(() => tender.retry(), /saved receipt/);
});

test("losing the drawer response cannot clear a receipt, retry payment or send another pulse", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "counter");
  const { calls, hardware } = mock([Error("timeout")], () => true, cash.recent);
  const tender = registerTenders(async path => {
    assert.equal(path, "pay");
    return receipt;
  }, cash, () => {}, () => undefined);
  const paid = await tender.charge({ key: receipt.key, total: 100, value: "signed", signature: "proof" }, 110);
  assert.equal(await hardware.drawer(paid), "uncertain");
  assert.deepEqual(journal(sqlite, "counter").recent(), [receipt]);
  assert.equal(cash.state(), null);
  assert.equal(calls.length, 1);
  assert.throws(() => tender.retry(), /saved receipt/);
});

test("stale payment, wrong account, zero cash, offline and packaged codes fail before dispatch", async () => {
  const { hardware, calls } = mock([]);
  assert.equal(await hardware.drawer({ ...receipt, key: "old" }), "blocked");
  assert.equal(await hardware.receipt({ ...receipt, invoice: "wrong" }, true), "blocked");
  assert.equal(await hardware.label({ ...product, scan: { unitId: 5 } }), "blocked");
  assert.equal(await hardware.label({ ...product, scan: { weighted: true } }), "blocked");
  assert.equal(calls.length, 0);
  for (const session of [mock([], () => false), mock([], () => true, () => []),
    mock([], () => true, () => [{ ...receipt, cash: 0 }])]) {
    assert.equal(await session.hardware.drawer(receipt), "blocked");
    assert.equal(session.calls.length, 0);
  }
});

test("print routes have separate operation IDs and never take a queue, bitmap or drawer action", async () => {
  const r = { ...result, type: "print_receipt" };
  const { hardware, calls } = mock([{ ...result, type: "print_label" }, r, { ...r, status: "failed", queue: "paper_out" }]);
  assert.equal(await hardware.label(product), "accepted");
  assert.equal(await hardware.receipt(receipt, false), "accepted");
  assert.equal(await hardware.receipt(receipt, true), "paper_out");
  assert.deepEqual(calls.map(c => c.body), [
    { action: "label", variantId: 5, barcode: "0050381241", requestId: "print-0" },
    { action: "receipt", key: "cash-1", copy: false, requestId: "print-1" },
    { action: "receipt", key: "cash-1", copy: true, requestId: "print-2" },
  ]);
});

test("malformed, mismatched, interrupted and timed-out status reads never resubmit", async () => {
  const pending = { ...result, status: "received" };
  for (const reply of [null, { ...result, terminalId: 3 }, { ...result, id: 12 }, { ...result, type: "print_receipt" },
    { ...result, status: "unknown_outcome" }, Error("forbidden")]) {
    const { hardware, calls } = mock([pending, reply]);
    assert.equal(await hardware.drawer(receipt), "uncertain");
    assert.equal(calls.length, 2);
  }
  const stuck = mock(Array(20).fill(pending));
  assert.equal(await stuck.hardware.drawer(receipt), "uncertain");
  assert.equal(stuck.calls.length, 12);
  assert.equal(stuck.calls.filter(c => c.body.action === "drawer").length, 1);
  let checks = 0;
  const suspended = mock([pending, result], () => ++checks === 1);
  assert.equal(await suspended.hardware.drawer(receipt), "uncertain");
  assert.equal(suspended.calls.length, 1);
  assert.equal(await mock([Error("forbidden")]).hardware.drawer(receipt), "blocked");
});
