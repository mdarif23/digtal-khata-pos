import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { updateDecision, updateJournalClear } from "@ezpos/pos-core";
import { open, grant, receipt } from "./allowance-fixture.mjs";
import { reconcile } from "../src/platform/allowances.ts";
import { journal } from "../src/platform/cash.ts";
import { basketDraft } from "../src/platform/basketDraft.ts";
import { phoneCounter } from "../src/platform/counter.ts";
import { trades } from "../src/platform/trade.ts";
import { offices } from "../src/platform/office.ts";
import { stocks } from "../src/platform/stock.ts";
import { registerOperations } from "../src/platform/registerOperations.ts";

const local = { platform: "android-arm64", id: "com.ezpos.mobile.pilot.d01", build: 2, idle: true };
const offer = { platform: local.platform, id: local.id, current: 2, target: 3,
  issued: 1, expires: 100, distribution: "hold" };
const lost = async () => { throw Error("no response"); };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "d05-mobile-"));
  let store;
  t.after(() => { store?.db.close(); rmSync(dir, { recursive: true, force: true }); });
  function restart() {
    store?.db.close();
    store = open(join(dir, "register.db"));
    const { sqlite, ledger } = store;
    const cash = journal(sqlite, "first");
    ledger();
    for (const create of [trades, offices, stocks, phoneCounter, registerOperations])
      create(sqlite, "first", () => "new", lost, () => false, () => false);
    const draft = basketDraft(sqlite, "first");
    return { ...store, cash, draft };
  }
  const check = () => updateDecision(offer, local, () => updateJournalClear(store.sqlite, local.platform), 50);
  return { restart, check, file: join(dir, "register.db") };
}

for (const stage of ["pending", "ack"]) {
  test("an interrupted " + stage + " sale blocks update review until one resolution survives restart", async t => {
    const { restart, check, file } = fixture(t);
    const child = spawnSync(process.execPath, ["--experimental-strip-types",
      fileURLToPath(new URL("./allowance-crash.mjs", import.meta.url)), file, stage]);
    assert.equal(child.status, 42, child.stderr.toString());
    const first = restart();
    assert.equal(first.ledger().list()[0].state, stage);
    assert.equal(check(), "deferred");
    assert.equal(first.remaining(), 0);

    const calls = [];
    const sync = (store, drop) => reconcile(store.ledger(), async () => assert.fail(),
      async (path, body) => {
        calls.push(path);
        if (path === "upload") {
          assert.deepEqual(body, { key: "slot", cash: 6000, at: 1100 });
          return receipt;
        }
        assert.equal(path, "resolve");
        assert.deepEqual(body, { key: "slot", saleId: receipt.saleId });
        if (drop) throw Error("lost resolution");
        return { ...body, state: "confirmed" };
      }, () => false);
    await assert.rejects(sync(first, true), /lost resolution/);
    const next = restart();
    assert.equal(check(), "deferred");
    assert.equal(next.ledger().list()[0].state, "ack");
    await sync(next, false);
    const final = restart();
    await sync(final, false);
    assert.deepEqual(calls, stage === "pending" ? ["upload", "resolve", "resolve"] : ["resolve", "resolve"]);
    assert.equal(check(), "review");
    assert.equal(final.remaining(), 0);
    assert.equal(final.db.prepare("SELECT COUNT(*) n FROM android_sales").get().n, 1);
    assert.equal(final.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(final.db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

test("Android defers across restart with a frozen payment, then preserves the confirmed receipt", t => {
  const { restart, check } = fixture(t);
  const first = restart();
  assert.equal(check(), "review");
  const quote = { key: "cash-key", value: "q", signature: "proof", total: 10 };
  first.cash.freeze(quote, 10);
  assert.equal(check(), "deferred");
  const next = restart();
  next.sqlite.execSync("PRAGMA query_only=ON");
  assert.equal(check(), "deferred");
  assert.equal(next.cash.state().key, quote.key);
  next.sqlite.execSync("PRAGMA query_only=OFF");
  next.cash.confirm({ key: quote.key, invoice: "INV-1", cash: 10, total: 10, change: 0, items: [{}] });
  const final = restart();
  assert.equal(check(), "review");
  assert.equal(final.cash.last().invoice, "INV-1");
});

test("Android defers for other cashiers, malformed storage, draft baskets and unused offline grants", t => {
  const { restart, check } = fixture(t);
  const { sqlite, draft, ledger } = restart();
  draft.save(1, [{ variantId: 1, name: "Test", quantity: 1, unit: { id: null, factor: 1, label: "pc" } }], true);
  assert.equal(check(), "deferred");
  draft.clear();
  for (const table of ["office_history","stock_history","trade_history","android_counter","register_history"]) {
    for (const body of ['{"pending":{"id":"x"}}', "invalid"]) {
      sqlite.runSync("INSERT INTO " + table + " VALUES('other',?)", body);
      assert.equal(check(), "deferred", table);
      sqlite.runSync("DELETE FROM " + table + " WHERE scope='other'");
    }
  }
  assert.equal(check(), "review");
  grant(ledger("other"));
  assert.equal(check(), "deferred");
  assert.equal(restart().ledger("other").list().length, 1);
  assert.equal(check(), "deferred");
});

test("Android rejects incompatible schemas, incomplete journals, expired notices and different builds", t => {
  const { restart, check } = fixture(t);
  const { sqlite } = restart();
  sqlite.execSync("PRAGMA user_version=2");
  assert.equal(check(), "deferred");
  sqlite.execSync("PRAGMA user_version=0; DROP TABLE stock_history");
  assert.equal(check(), "deferred");
  for (const delta of [{ id: "com.ezpos.mobile" }, { current: 3 }, { target: 2 }, { expires: 50 },
    { distribution: "public" }, { issued: 51 }, { platform: "windows-x64" }])
    assert.equal(updateDecision({ ...offer, ...delta }, local, () => true, 50), null);
  assert.equal(updateDecision(offer, { ...local, idle: false }, () => true, 50), "deferred");
});
