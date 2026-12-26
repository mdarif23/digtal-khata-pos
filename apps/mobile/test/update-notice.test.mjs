import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { updateDecision, updateJournalClear } from "@ezpos/pos-core";
import { open, grant } from "./allowance-fixture.mjs";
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
  return { restart, check };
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
