import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { grant, open, receipt } from "./allowance-fixture.mjs";
import { reconcile } from "../src/platform/allowances.ts";
import { isStorageError } from "../src/platform/storageError.ts";

// Limit only the temporary SQLite file. Force real page allocation inside
// each transaction without filling the host disk or changing the app schema.
for (const stage of ["pending", "ack", "confirmed"]) {
  test("SQLite full during " + stage + " preserves the last durable step", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "offline-capacity-"));
    const path = join(dir, "cash.db");
    let local = open(path);
    t.after(() => {
      local.db.close();
      rmSync(dir, { recursive: true });
    });
    local.db.exec("PRAGMA journal_mode=WAL");
    let ledger = local.ledger();
    grant(ledger);
    local.db.exec(`CREATE TABLE pressure(data BLOB);
      CREATE TRIGGER fill AFTER UPDATE ON android_slots WHEN NEW.state='${stage}'
      BEGIN INSERT INTO pressure VALUES(zeroblob(262144)); END;`);
    const pages = local.db.prepare("PRAGMA page_count").get().page_count;
    local.db.exec("PRAGMA max_page_count=" + pages);
    const calls = [];
    const sync = () => reconcile(ledger, async () => assert.fail(),
      async (route, body) => {
        calls.push(route);
        assert.equal(body.key, "slot");
        return route === "upload" ? receipt : { key: "slot", saleId: 1, state: "confirmed" };
      }, () => false);
    const sell = () => ledger.sell("slot", 6000, () => 1100);
    const full = (e) => e.errcode === 13 && isStorageError(e);
    if (stage === "pending") assert.throws(sell, full);
    else {
      sell();
      await assert.rejects(sync(), full);
    }
    local.db.close();
    local = open(path);
    ledger = local.ledger();
    assert.equal(local.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(ledger.list()[0].state, {pending:"ready", ack:"pending", confirmed:"ack"}[stage]);
    assert.equal(local.remaining(), stage === "pending" ? 5000 : 0);
    local.db.exec("DROP TRIGGER fill");
    if (stage === "pending") sell();
    await sync();
    await sync();
    assert.equal(ledger.list()[0].state, "confirmed");
    assert.equal(local.db.prepare("SELECT count(*) AS n FROM android_sales").get().n, 1);
    assert.deepEqual(calls, {
      pending: ["upload", "resolve"],
      ack: ["upload", "upload", "resolve"],
      confirmed: ["upload", "resolve", "resolve"],
    }[stage]);
  });
}
