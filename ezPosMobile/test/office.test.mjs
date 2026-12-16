import { OfficePanel } from "@ezpos/pos-core";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offices } from "../src/platform/office.ts";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wave-d-")),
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
      offices(
        sqlite,
        scope,
        randomUUID,
        transport,
        (e) => e.message === "rejected",
        () => false,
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
const expense = {
  action: "expense",
  title: "Private title",
  category: null,
  cents: 1250,
  day: "2026-12-15",
};
test("unknown expense requires the same receipt and amount after SQLite restart", async (t) => {
  const f = fixture(t);
  let result;
  const first = f.client(async (c) => {
    result = {
      action: c.action,
      key: c.key,
      cents: c.cents,
      status: "Unpaid",
      document: 91,
    };
    throw Error("timeout");
  });
  await assert.rejects(first.write(expense), /timeout/);
  assert.doesNotMatch(JSON.stringify(first.read()), /Private/);
  f.restart();
  assert.deepEqual(f.client(null, "B").read(), {});
  const retry = f.client(async (c) => {
    assert.deepEqual(c, { action: "recover", key: result.key });
    return result;
  });
  assert.throws(() => retry.clear());
  await assert.rejects(retry.write(expense));
  result.cents = 12;
  await assert.rejects(retry.recover(result.key));
  result.cents = 1250;
  await retry.recover(result.key);
  assert.deepEqual(retry.read(), { last: result });
});
test("SQLite failure prevents sending, definite rejections allow correction", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const client = f.client(async () => {
    calls++;
    throw Error("rejected");
  });
  await assert.rejects(client.write(expense), /rejected/);
  assert.deepEqual(client.read(), {});
  f.lock();
  await assert.rejects(client.write(expense));
  assert.equal(calls, 1);
});
test("manual dispatch requires review, saves no tracking details and rejects a foreign order", async (t) => {
  const f = fixture(t);
  const sent = [];
  const client = f.client(async (c) => {
    if (c.action === "menu") return { sections: ["orders"] };
    if (c.action === "list")
      return { rows: [{ id: 12, tag: "signed", actions: ["dispatch"] }] };
    sent.push(c);
    return { action: "dispatch", document: 7, key: c.key, status: "shipped" };
  });
  const panel = new OfficePanel(client, () => {});
  await panel.open();
  panel.start("dispatch", panel.page.rows[0]);
  panel.change("courier", "Pilot courier");
  await panel.confirm();
  assert.equal(panel.review, undefined);
  panel.change("tracking", "Private tracking");
  await panel.confirm();
  assert.equal(sent.length, 0);
  await Promise.all([panel.confirm(), panel.confirm()]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 12);
  assert.deepEqual(panel.history.pending, {
    action: "dispatch",
    key: sent[0].key,
    expected: 12,
  });
});
test("period selection and exact expense cents are preserved across draft review", async () => {
  const sent = [];
  const panel = new OfficePanel(
    {
      local: async () => ({}),
      menu: async () => ({
        sections: ["day", "expenses"],
        expense: true,
        today: expense.day,
      }),
      list: async (section, query, after, period) => ({
        rows: [],
        day: period,
      }),
      write: async (c) => sent.push(c),
    },
    () => {},
  );
  await panel.open();
  await panel.select("day", "yesterday");
  assert.equal(panel.page.day, "yesterday");
  await panel.select("expenses");
  panel.start("expense");
  panel.change("title", expense.title);
  panel.change("amount", "12.504");
  await panel.confirm();
  assert.equal(panel.review, undefined);
  panel.change("amount", "12.50");
  await panel.confirm();
  assert.equal(sent.length, 0);
  await panel.confirm();
  assert.deepEqual(sent, [expense]);
});
