import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { phoneCounter } from "../src/platform/counter.ts";
const qr = "ezpos-scan-v1:" + "1".repeat(48);
const row = {
  variantId: 17,
  name: "Tea",
  quantity: 2,
  unit: { id: 3, label: "box", factor: 6 },
};
const paired = { id: randomUUID(), terminal: 93 };
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-scanner-"));
  const path = join(dir, "mobile.db");
  let db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sqlite = {
    execSync: (q) => db.exec(q),
    runSync: (q, ...a) => db.prepare(q).run(...a),
    getAllSync: (q, ...a) => db.prepare(q).all(...a),
  };
  return {
    at: (post, scope = "branch-1") =>
      phoneCounter(
        sqlite,
        scope,
        randomUUID,
        post,
        (e) => e.message === "rejected",
      ),
    restart() {
      db.close();
      db = new DatabaseSync(path);
    },
    lock() {
      db.exec("PRAGMA query_only=ON");
    },
  };
}
test("lost handoff reply stays tied to the original basket, packaging and branch after restart", async (t) => {
  const device = setup(t);
  let first;
  const initial = device.at(async (op) => {
    first = op;
    throw Error("disconnect");
  });
  await assert.rejects(initial.hold([row]), /disconnect/);
  assert.deepEqual(first.items, [
    { variantId: 17, quantity: 2, uomConversionId: 3 },
  ]);
  assert.deepEqual(Object.keys(first).sort(), ["action", "id", "items"]);
  device.restart();
  assert.deepEqual(device.at(assert.fail, "branch-2").read(), {});
  const next = device.at(async (op) => {
    assert.deepEqual(op, first);
    return { id: op.id, accepted: true };
  });
  await assert.rejects(next.hold([row]));
  await next.retry();
  assert.equal(next.read().held, first.id);
  await assert.rejects(next.retry());
});
test("one scanner, one in-flight event, exact acknowledgement and explicit disconnect", async (t) => {
  const device = setup(t);
  let event;
  const scanner = device.at(async (op) => {
    if (op.action === "pair") return paired;
    event = op;
    throw Error("reply lost");
  });
  await assert.rejects(scanner.pair("other"));
  await scanner.pair(qr);
  assert.ok(!JSON.stringify(scanner.read()).includes(qr));
  await assert.rejects(scanner.pair(qr));
  await assert.rejects(scanner.hold([row]));
  await assert.rejects(scanner.scan("tea"), /reply lost/);
  await assert.rejects(scanner.scan("tea"));
  await assert.rejects(scanner.disconnect());
  device.restart();
  const ack = { ...paired, event: event.event, label: "Tea", quantity: 1 };
  for (const change of [
    { event: randomUUID() },
    { id: randomUUID() },
    { quantity: 0 },
  ]) {
    const wrong = device.at(async () => ({ ...ack, ...change }));
    await assert.rejects(wrong.retry());
    assert.deepEqual(wrong.read().pending, event);
  }
  const recovered = device.at(async (op) => {
    if (op.action === "disconnect")
      return { id: paired.id, disconnected: true };
    assert.deepEqual(op, event);
    return ack;
  });
  await recovered.retry();
  assert.equal(recovered.read().last, "Tea × 1");
  await recovered.disconnect();
  assert.deepEqual(recovered.read(), {});
  await assert.rejects(recovered.scan("tea"));
});
test("a repeated camera frame cannot create a second event while awaiting the first response", async (t) => {
  const device = setup(t);
  let release;
  let count = 0;
  const scanner = device.at(async (op) => {
    if (op.action === "pair") return paired;
    count++;
    return new Promise((resolve) => {
      release = () => resolve({ ...op, label: "Tea", quantity: 1 });
    });
  });
  await scanner.pair(qr);
  const sending = scanner.scan("1234");
  await assert.rejects(scanner.scan("1234"));
  assert.equal(count, 1);
  release();
  await sending;
});
test("a failed SQLite save cannot dispatch a basket or scan", async (t) => {
  const device = setup(t);
  let count = 0;
  const phone = device.at(async () => {
    count++;
  });
  device.lock();
  await assert.rejects(phone.hold([row]));
  assert.equal(count, 0);
});
test("rejected barcode permits correction but keeps the original receiving counter", async (t) => {
  const phone = setup(t).at(async (op) => {
    if (op.action === "pair") return paired;
    throw Error("rejected");
  });
  await phone.pair(qr);
  await assert.rejects(phone.scan("unknown"));
  assert.deepEqual(phone.read(), { link: paired });
});
