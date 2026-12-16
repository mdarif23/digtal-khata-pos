import { StockPanel, stockCommand } from "@ezpos/pos-core";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stocks } from "../src/platform/stock.ts";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wave-c-")),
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
      stocks(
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
const order = {
  id: 7,
  tag: "a".repeat(64),
  tracking: "serial",
  factor: 2,
  actions: ["receive"],
};
const menu = { sections: ["orders"], locations: [] };
test("scanning and reviewing a pack never post it, serials are per base unit", async () => {
  const sent = [];
  const panel = new StockPanel(
    {
      local: async () => ({}),
      menu: async () => menu,
      list: async () => [order],
      write: async (cmd) => sent.push(cmd),
    },
    () => {},
  );
  await panel.open();
  panel.choose("orders");
  panel.search("TEA");
  assert.equal(panel.rows, undefined);
  await panel.find();
  panel.edit({
    action: "receive",
    row: panel.rows[0],
    values: { quantity: "1", serials: "x,x" },
  });
  await panel.confirm();
  assert.match(panel.error, /unique serial/);
  panel.change("serials", "x,y");
  await panel.confirm();
  assert.equal(sent.length, 0);
  assert.deepEqual(panel.review.serials, ["x", "y"]);
  await Promise.all([panel.confirm(), panel.confirm()]);
  assert.equal(sent.length, 1);
});
test("a lost receipt survives a restart and rejects a foreign or inconsistent acknowledgement", async (t) => {
  const f = fixture(t);
  const cmd = stockCommand(
    {
      row: order,
      action: "receive",
      values: { quantity: "1", serials: "PRIVATE-A,PRIVATE-B" },
    },
    menu,
  );
  const first = f.client(async () => {
    throw Error("timeout");
  });
  await assert.rejects(first.write(cmd), /timeout/);
  const { pending } = first.read();
  assert.doesNotMatch(JSON.stringify(pending), /PRIVATE/);
  f.restart();
  assert.deepEqual(f.client(null, "other").read(), {});
  const reply = {
    key: pending.key,
    id: 7,
    action: "receive",
    document: 90,
    variant: 1,
    before: 3,
    after: 5,
    delta: 2,
    status: "received",
  };
  let result = { ...reply, after: 4 };
  const retry = f.client(async (c) => {
    assert.deepEqual(c, { action: "recover", key: pending.key });
    return result;
  });
  assert.throws(() => retry.clear());
  await assert.rejects(retry.write(cmd));
  await assert.rejects(retry.recover(pending.key));
  result = { ...reply, id: 8 };
  await assert.rejects(retry.recover(pending.key));
  result = reply;
  await retry.recover(pending.key);
  assert.deepEqual(retry.read(), { last: reply });
});
test("definitive rejections clear the attempt and unwritable SQLite prevents posting", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const client = f.client(async () => {
    calls++;
    throw Error("rejected");
  });
  const cmd = {
    action: "adjust",
    id: 1,
    quantity: 0,
    kind: "lost",
    reason: "Missing",
  };
  await assert.rejects(client.write(cmd), /rejected/);
  assert.deepEqual(client.read(), {});
  f.lock();
  await assert.rejects(client.write(cmd));
  assert.equal(calls, 1);
});
