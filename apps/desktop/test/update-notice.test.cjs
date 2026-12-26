const { test } = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { mkdtempSync, rmSync } = require("node:fs");
const { buildSync } = require("esbuild");
const { Journal } = require("../build/journal.cjs");

const offer = { platform: "windows-x64", id: "com.ezpos.pilot.d01", current: 3,
  target: 4, issued: Date.now() - 1000, expires: Date.now() + 60000, distribution: "hold" };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "d05-window-"));
  const outfile = join(dir, "notice.cjs");
  buildSync({ entryPoints: [join(__dirname, "../src/main/updateNotice.ts")],
    bundle: true, platform: "node", outfile });
  const { WindowsNotice } = require(outfile);
  let db;
  function restart() {
    db?.close();
    db = new Journal(join(dir, "register.sqlite"));
    return db;
  }
  t.after(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  const notice = (cpus = 2, version = "0.9.1-d01.3") => new WindowsNotice(offer, offer.id, version, cpus);
  const clear = async () => {
    const { updateJournalClear } = await import("@ezpos/pos-core");
    return () => updateJournalClear(db.offlineStorage(), "windows-x64");
  };
  return { restart, notice, clear };
}

test("Windows rejects stale, failed and open session lookups and keeps one CPU experimental", async t => {
  const { notice } = fixture(t);
  const window = notice();
  const label = () => window.label(true, () => true);
  const closed = () => Response.json({ success: true, data: null });
  assert.equal(notice(1).label(true, () => true), "One CPU · experimental");
  assert.equal(notice(0).label(true, () => true), null);
  assert.equal(notice(2, "0.9.0").label(true, () => true), null);
  const previous = window.invalidate();
  window.invalidate();
  await window.observe(previous, closed());
  assert.equal(label(), "Lab update deferred");
  for (const response of [Response.json({ success: true, data: { id: 1 } }),
    Response.json({ data: null }), new Response("bad"), new Response(null, { status: 503 })]) {
    await window.observe(window.invalidate(), response);
    assert.equal(label(), "Lab update deferred");
  }
  await window.observe(window.invalidate(), closed());
  assert.equal(label(), "Review lab build 4");
  assert.equal(window.label(false, () => true), "Lab update deferred");
  window.later();
  assert.equal(label(), null);
});

test("all Windows scopes defer during a sent sale across restart, receipt survives review", async t => {
  const { restart, notice, clear } = fixture(t);
  const prompt = notice();
  await prompt.observe(prompt.invalidate(), Response.json({ success: true, data: null }));
  const check = await clear();
  const first = restart();
  assert.equal(check(), true);
  const order = { kind: "sale", version: 1, scope: "other", destination: "ezpos://register/api",
    payload: { idempotencyKey: "sale-0001", items: [{ variantId: 1, quantity: 2 }],
      payments: [{ method: "cash", amount: 50 }] } };
  first.freeze("other", order, [{ quantity: 2 }]);
  assert.equal(check(), false);
  first.sending("other", order.payload);
  const next = restart();
  next.offlineStorage().execSync("PRAGMA query_only=ON");
  assert.equal(prompt.label(true, check), "Lab update deferred");
  assert.deepEqual(next.pending("other"), order);
  next.offlineStorage().execSync("PRAGMA query_only=OFF");
  next.confirm("other", "sale-0001", { sale: { id: 1, invoiceNumber: "R-1" },
    receipt: { saleId: 1, invoiceNumber: "R-1", finalTotal: 50, items: [] } });
  const final = restart();
  assert.equal(prompt.label(true, check), "Review lab build 4");
  assert.equal(final.saved("other", 1).invoiceNumber, "R-1");
});

test("Windows checks drafts, other cashier histories and storage compatibility", async t => {
  const { restart, clear } = fixture(t);
  const check = await clear();
  const db = restart();
  db.saveDraft("a", [{ quantity: 1 }], null);
  assert.equal(check(), false);
  db.saveDraft("a", [], null);
  for (const key of ["trade", "office", "stock", "register"]) {
    db.cache("b", key + "-history", { pending: { key: "unsent" } });
    assert.equal(check(), false);
    db.cache("b", key + "-history", {});
  }
  assert.equal(check(), true);
  db.offlineStorage().execSync("PRAGMA user_version=2");
  assert.equal(check(), false);
  db.offlineStorage().execSync("PRAGMA user_version=1; CREATE TABLE android_slots(state TEXT)");
  assert.equal(check(), false);
});
