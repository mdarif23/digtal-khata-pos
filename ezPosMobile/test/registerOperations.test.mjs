import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOperations } from "../src/platform/registerOperations.ts";
import { planCollection } from "@ezpos/pos-core";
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
test("lost close retains only the original key and total, never the count sheet or notes", async (t) => {
  const f = fixture(t);
  const cmd = {
    action: "close", shiftId: 5, amount: 13.75,
    denominations: [{value: 10, count: 1}, {value: 1, count: 3}, {value: 0.25, count: 3}],
    notes: "Private closing note", closeWindow: "2026-12-23T10:00:00.000Z",
  };
  let issued;
  const first = f.client(async body => {
    issued = body;
    throw Error("lost reply");
  });
  await assert.rejects(first.write({...cmd,amount:13.76}));
  assert.equal(issued,undefined);
  await assert.rejects(first.write(cmd),/lost reply/);
  assert.deepEqual(issued,{...cmd,key:issued.key});
  f.restart();
  const expected = { action:"close", shiftId:5, key:issued.key, amount:13.75 };
  const response = { ...expected, expected:14, difference:-0.25 };
  const retry = f.client(async body => {
    assert.deepEqual(body,{action:"recover",key:issued.key});
    return { ...response, notes:cmd.notes, denominations:cmd.denominations };
  });
  assert.deepEqual(retry.read().pending,expected);
  assert.deepEqual(f.client(assert.fail,"B").read(),{});
  await retry.recover();
  f.restart();
  assert.deepEqual(retry.read(),{last:response});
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

test("multi-invoice cash uses the chosen order and integer cents for partial settlement", () => {
  const first = { saleId: 12, customerId: 4, balance: 0.1, name: "Private" };
  const next = { saleId: 10, customerId: 4, balance: 0.25, name: "Private" };
  assert.deepEqual(planCollection(5, [first, next], 0.3), {
    action: "collect",
    shiftId: 5,
    customerId: 4,
    amount: 0.3,
    allocations: [
      { saleId: 12, balance: 0.1, amount: 0.1 },
      { saleId: 10, balance: 0.25, amount: 0.2 },
    ],
  });
  assert.deepEqual(planCollection(5, [next], 0.2), {
    action: "collect",
    shiftId: 5,
    customerId: 4,
    saleId: 10,
    amount: 0.2,
    balance: 0.25,
  });
  for (const invalid of [0, 0.1, 0.101, 0.36, Infinity]) {
    assert.equal(planCollection(5, [first, next], invalid), undefined);
  }
  assert.equal(planCollection(5, [first, first], 0.2), undefined);
  assert.equal(
    planCollection(5, [first, { ...next, customerId: 8 }], 0.2),
    undefined,
  );
  const many = Array.from({ length: 26 }, (_, i) => ({
    ...first,
    saleId: i + 1,
  }));
  assert.equal(planCollection(5, many, 2.6), undefined);
  assert.equal(
    planCollection(5, many.slice(0, 25), 2.5).allocations.length,
    25,
  );
});

test("a lost multi-invoice reply stays blocked until every leg reconciles on the issuing register", async (t) => {
  const f = fixture(t);
  const cmd = planCollection(
    5,
    [
      { saleId: 8, customerId: 4, balance: 20 },
      { saleId: 9, customerId: 4, balance: 12.35 },
    ],
    25,
  );
  let receipt;
  let attempts = 0;
  const api = f.client(async ({ key }) => {
    attempts++;
    receipt = {
      action: "collect",
      key,
      shiftId: 5,
      amount: 25,
      allocations: [
        { saleId: 8, paymentId: 21, invoice: "A", amount: 20, remaining: 0 },
        { saleId: 9, paymentId: 22, invoice: "B", amount: 5, remaining: 7.35 },
      ],
    };
    throw Error("lost reply");
  });
  for (const allocations of [
    [cmd.allocations[0]],
    [cmd.allocations[1], cmd.allocations[0]],
    [cmd.allocations[0], { ...cmd.allocations[1], saleId: 8 }],
    [cmd.allocations[0], { ...cmd.allocations[1], balance: 4 }],
    [cmd.allocations[0], { ...cmd.allocations[1], amount: 4 }],
  ]) {
    await assert.rejects(api.write({ ...cmd, allocations }));
  }
  assert.equal(attempts, 0);
  await assert.rejects(api.write(cmd), /lost reply/);
  f.restart();
  assert.equal(attempts, 1);
  assert.equal(api.read().pending.customerId, undefined);
  assert.deepEqual(f.client(assert.fail, "B").read(), {});
  const [a, b] = receipt.allocations;
  const mixed = f.client(async () => ({
    ...receipt,
    shiftId: null,
    action: "cancelled",
  }));
  await assert.rejects(mixed.recover());
  assert.throws(mixed.clear);
  for (const allocations of [
    undefined,
    [a],
    [b, a],
    [a, b, b],
    [a, { ...b, remaining: 7.36 }],
    [a, { ...b, paymentId: a.paymentId }],
    [a, { ...b, saleId: 10 }],
    [a, { ...b, amount: 4 }],
    [a, { ...b, invoice: "" }],
  ]) {
    const bad = f.client(async () => ({ ...receipt, allocations }));
    await assert.rejects(bad.recover());
    assert.throws(bad.clear);
  }
  await assert.rejects(api.write(cmd));
  const retry = f.client(async (body) => {
    assert.deepEqual(body, { action: "recover", key: receipt.key });
    return receipt;
  });
  assert.deepEqual(await retry.recover(), receipt);
  assert.equal(attempts, 1);
  f.restart();
  assert.deepEqual(retry.read(), { last: receipt });
  retry.clear();
});
