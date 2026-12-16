import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOperations } from "../src/platform/registerOperations.ts";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wave-a-")),
    path = join(dir, "register.db");
  let db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sqlite = {
    execSync: (q) => db.exec(q),
    runSync: (q, ...args) => db.prepare(q).run(...args),
    getAllSync: (q, ...args) => db.prepare(q).all(...args),
  };
  return {
    client: (transport, scope = "A") =>
      registerOperations(
        sqlite,
        scope,
        randomUUID,
        transport,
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
const collect = {
  action: "collect",
  shiftId: 5,
  customerId: 4,
  saleId: 8,
  balance: 60,
  amount: 40,
};
test("after a lost payment reply, recover only its key on the original register", async (t) => {
  const f = fixture(t);
  let receipt;
  const first = f.client(async (op) => {
    receipt = {
      key: op.key,
      shiftId: 5,
      action: "collect",
      paymentId: 12,
      invoice: "DUE-8",
      remaining: 20,
      amount: 40,
    };
    throw Error("timeout");
  });
  await assert.rejects(first.write(collect), /timeout/);
  f.restart();
  assert.deepEqual(f.client(assert.fail, "B").read(), {});
  for (const mismatch of [
    { shiftId: 6 },
    { action: "customer" },
    { key: randomUUID() },
    { remaining: 21 },
    { amount: 30 },
    { paymentId: 0 },
  ]) {
    const bad = f.client(async () => ({ ...receipt, ...mismatch }));
    await assert.rejects(bad.recover());
    assert.throws(bad.clear);
  }
  const retry = f.client(async (cmd) => {
    assert.deepEqual(cmd, { action: "recover", key: receipt.key });
    return receipt;
  });
  await assert.rejects(retry.write(collect));
  assert.deepEqual(await retry.recover(), receipt);
  f.restart();
  assert.deepEqual(retry.read(), { last: receipt });
  await assert.rejects(retry.recover());
});
test("drawer and contact recovery excludes notes and contact data", async (t) => {
  const f = fixture(t);
  for (const cmd of [
    { action: "cash_in", shiftId: 5, note: "Courier", amount: 30 },
    { action: "customer", name: "Private", phone: "01712345678", shiftId: 5 },
  ]) {
    const lost = f.client(async () => {
      throw Error("unknown");
    });
    await assert.rejects(lost.write(cmd));
    assert.doesNotMatch(
      JSON.stringify(lost.read()),
      /Private|Courier|01712345678/,
    );
    const check = f.client(async ({ key }) => ({
      action: "cancelled",
      shiftId: null,
      key,
    }));
    assert.equal((await check.recover()).action, "cancelled");
    check.clear();
  }
});
test("a failed local write blocks sending, a server rejection allows correction", async (t) => {
  const f = fixture(t);
  let count = 0;
  const api = f.client(async () => {
    count++;
    throw Error("rejected");
  });
  await assert.rejects(api.write({ ...collect, amount: 61 }));
  assert.equal(count, 0);
  await assert.rejects(api.write(collect), /rejected/);
  api.clear();
  f.lock();
  await assert.rejects(api.write(collect));
  assert.equal(count, 1);
});
test("a wrong closing difference cannot clear the counted shift", async (t) => {
  const f = fixture(t);
  const cmd = { action: "close", shiftId: 5, amount: 144 };
  const api = f.client(async (op) => ({ ...op, expected: 145, difference: 1 }));
  await assert.rejects(api.write(cmd));
  assert.throws(api.clear);
  const valid = f.client(async ({ key }) => ({
    ...cmd,
    key,
    expected: 145,
    difference: -1,
  }));
  assert.equal((await valid.recover()).difference, -1);
  valid.clear();
});
