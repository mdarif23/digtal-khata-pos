// Run after npm test --prefix apps/desktop builds the desktop SQLite journal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getCartTotals, offlineCash } from "@ezpos/pos-core";
import desktop from "../apps/desktop/build/journal.cjs";
import {
  open,
  grant,
  receipt,
} from "../apps/mobile/test/allowance-fixture.mjs";

test("both independent installs resolve the public core without relying on root hoisting", () => {
  const core = new URL("../packages/pos-core/", import.meta.url);
  for (const app of ["apps/desktop", "apps/mobile"]) {
    const root = new URL(`../${app}/`, import.meta.url);
    const fromClient = createRequire(new URL("package.json", root));
    assert.equal(realpathSync(new URL("node_modules/@ezpos/pos-core", root)), realpathSync(core), app);
    assert.equal(realpathSync(fromClient.resolve("@ezpos/pos-core")), realpathSync(new URL("dist/index.js", core)), app);
  }
});

function android(file) {
  const { db, ledger, remaining } = open(file);
  const l = ledger();
  return {
    issue: () => grant(l),
    available: () => remaining() / 5000,
    pay: (expired) => l.sell("slot", 6000, () => (expired ? 2000 : 1100)),
    pending: (scope) =>
      ledger(scope)
        .list()
        .some((s) => s.state === "pending"),
    confirm() {
      l.posted(receipt);
      l.finish({ key: "slot", state: "confirmed", saleId: 1 });
    },
    close: () => db.close(),
  };
}
function windows(file) {
  const db = new desktop.Journal(file);
  const key = "sale-0001";
  const payload = {
    idempotencyKey: key,
    items: [{ variantId: 1, quantity: 1 }],
    payments: [{ method: "cash", amount: 50 }],
  };
  const order = {
    kind: "sale",
    version: 1,
    scope: "cart:1",
    destination: "ezpos://register/api",
    payload,
  };
  return {
    issue(expired) {
      db.grant("a", {
        id: "slot",
        variantId: 1,
        units: 1,
        expiresAt: expired ? 0 : Date.now() + 60000,
      });
    },
    available: () => db.remaining("a", "slot"),
    pay: () => db.freeze("a", order, [], [{ id: "slot", units: 1 }]),
    pending: (scope) => !!db.pending(scope),
    confirm() {
      db.sending("a", payload);
      db.confirm("a", key, {
        sale: { id: 1, invoiceNumber: "R-1" },
        receipt: { saleId: 1, invoiceNumber: "R-1", finalTotal: 50, items: [] },
      });
    },
    close: () => db.close(),
  };
}
for (const factory of [windows, android]) {
  test(factory.name + " refuses an expired grant without consuming it", () => {
    const store = factory(":memory:");
    try {
      store.issue(true);
      assert.throws(() => store.pay(true));
      assert.equal(store.available(), 1);
      assert.equal(store.pending("a"), false);
    } finally {
      store.close();
    }
  });
  test(
    factory.name +
      " persists exactly one scoped debit through restart and acknowledgement",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "ezpos-conformance-"));
      const path = join(dir, "pilot.db");
      let store = factory(path);
      try {
        store.issue(false);
        store.pay(false);
        store.close();
        store = factory(path);
        assert.equal(store.pending("a"), true);
        assert.equal(store.pending("b"), false);
        assert.equal(store.available(), 0);
        assert.throws(() => store.pay(false));
        store.confirm();
        assert.equal(store.pending("a"), false);
        assert.equal(store.available(), 0);
        assert.throws(() => store.confirm());
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  );
}

// Version 2 uses the same quoted basket on both platforms. Prices and VAT
// are in taka, while discounts, the cash payment and receipt use poisha.
const key = "48e9d806-9077-4dfc-81a5-26809cf31994";
const priceRef = "981c392f-5993-4550-a733-6daffd5a3419";
const request = {
  key, pricingVersion: 2, shiftId: 2,
  items: [{ variantId: 1, quantity: 2 }, { variantId: 2, quantity: 1 }],
};
const quoted = {
  ...request, priceRef, scope: "register", business: "Demo",
  issued: 1000, verified: 1000, expires: 2000,
  names: ["Tea", "Milk"], prices: "[[1,2,23.75],[2,1,12.50]]",
  subtotal: 6000, savings: 1000, offers: [{ name: "Tea offer", amount: 1000 }],
  vat: 1.25, poisha: 5125,
};
const payment = { key, priceRef, at: 1100, cash: 6000, total: 5125 };
const posted = { key, invoice: "R-2", saleId: 2, at: 1100, cash: 6000, total: 5125, change: 875 };
const confirmed = { key, state: "confirmed", saleId: 2 };

test("web totals agree with the discounted cash quote used by both SQLite readers", () => {
  const cart = offlineCash.priceLines(quoted).map(({ quantity, price }) => ({
    quantity, variants: [{ sellingPrice: price }],
  }));
  const totals = getCartTotals(cart, { type: "fixed", value: 10 }, 2.5);
  assert.equal(totals.itemsBase * 100, quoted.subtotal);
  assert.equal(totals.cartDiscountAmount * 100, quoted.savings);
  assert.equal(totals.vat, quoted.vat);
  assert.equal(totals.finalTotal * 100, payment.total);
  assert.equal(payment.cash - payment.total, posted.change);
});

const current = { desktop, open, offlineCash };

// Supply a trusted, separately built checkout to exercise the previous
// readers in both directions. Never open a real installed profile here.
async function priorReaders(root) {
  const load = file => import(pathToFileURL(join(root, file)).href);
  // Prior builds can predate the move to apps/desktop.
  const desktopDir = existsSync(join(root, "apps/desktop/package.json")) ? "apps/desktop" : "ezPosDesktop";
  const oldDesktop = (await load(join(desktopDir, "build/journal.cjs"))).default;
  const mobileDir = existsSync(join(root, "apps/mobile/package.json")) ? "apps/mobile" : "ezPosMobile";
  const oldMobile = await load(join(mobileDir, "test/allowance-fixture.mjs"));
  const fromPrior = createRequire(join(root, desktopDir, "package.json"));
  const core = await import(pathToFileURL(fromPrior.resolve("@ezpos/pos-core")).href);
  assert.notEqual(oldDesktop.Journal, desktop.Journal);
  assert.notEqual(oldMobile.open, open);
  assert.notEqual(core.offlineCash, offlineCash);
  return { desktop: oldDesktop, open: oldMobile.open, offlineCash: core.offlineCash };
}

function pricedLedger(t, platform) {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-pricing-"));
  const file = join(dir, "pilot.db");
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return function restart(reader = current, scope = "a", queryOnly = false) {
    db?.close();
    db = undefined;
    let ledger;
    if (platform === "windows") {
      db = new reader.desktop.Journal(file);
      const storage = db.offlineStorage();
      ledger = reader.offlineCash.allowances(storage, scope, quoted.scope);
      if (queryOnly) storage.execSync("PRAGMA query_only=ON");
    } else {
      const mobile = reader.open(file);
      db = mobile.db;
      db.exec("PRAGMA journal_mode=WAL");
      ledger = mobile.ledger(scope, quoted.scope);
      if (queryOnly) db.exec("PRAGMA query_only=ON");
    }
    return ledger;
  };
}

for (const platform of ["windows", "android"]) {
  const priorRoot = process.env.EZPOS_PRIOR_READER_ROOT;
  const route = priorRoot ? "upgrade and compatible return" : "restart";
  test(platform + " " + route + " keeps cash and unused stock distinct after a failed receipt write", async t => {
    const previous = priorRoot ? await priorReaders(realpathSync(priorRoot)) : current;
    const restart = pricedLedger(t, platform);
    const unused = "d6c15cc9-e25c-45c8-a45a-6ab52ac40b2d";
    const original = restart(previous);
    original.begin(request);
    original.accept(quoted);
    original.sell(key, payment.cash, () => payment.at);
    original.begin({ ...request, key: unused });
    original.accept({ ...quoted, key: unused });
    const saved = original.list();
    assert.deepEqual(saved[0], { key, request, ticket: quoted, payment, state: "pending" });
    assert.equal(saved[1].state, "ready");
    assert.deepEqual(restart(current, "other-register").list(), []);

    const calls = [];
    const sync = (reader, ledger) => reader.offlineCash.reconcile(ledger, assert.fail, async (path, body) => {
      calls.push(path);
      if (path === "upload") {
        assert.deepEqual(body, payment);
        return posted;
      }
      assert.equal(path, "resolve");
      if (body.key === unused) {
        assert.deepEqual(body, { key: unused, saleId: null });
        return { ...body, state: "released" };
      }
      assert.deepEqual(body, { key, saleId: posted.saleId });
      if (calls.length === 3) throw Error("lost confirmation");
      return confirmed;
    }, () => false);

    // The server accepted the upload, but this SQLite connection cannot
    // record its receipt. A restart must retry the exact original payment.
    const readOnly = restart(current, "a", true);
    await assert.rejects(sync(current, readOnly), { errcode: 8 });
    const upgraded = restart();
    assert.deepEqual(upgraded.list(), saved);
    assert.throws(() => upgraded.sell(key, payment.cash, () => payment.at));
    upgraded.surrender(unused);
    await assert.rejects(sync(current, upgraded), /lost confirmation/);

    const returned = restart(previous);
    assert.deepEqual(returned.list(), [
      { ...saved[0], state: "ack", receipt: posted },
      { ...saved[1], state: "returning" },
    ]);
    await sync(previous, returned);
    const reopened = restart();
    await sync(current, reopened);
    assert.deepEqual(calls, ["upload", "upload", "resolve", "resolve", "resolve"]);
    assert.deepEqual(reopened.list(), [{ ...saved[0], state: "confirmed", receipt: posted }]);
    assert.throws(() => reopened.begin(request));
    assert.throws(() => reopened.begin({ ...request, key: unused }));
  });

  test(platform + " v2 refuses expired cash after restart", t => {
    const restart = pricedLedger(t, platform);
    const ledger = restart();
    ledger.begin(request);
    ledger.accept(quoted);
    const reopened = restart();
    assert.throws(() => reopened.sell(key, payment.cash, () => quoted.expires));
    assert.deepEqual(reopened.list(), [{ key, request, ticket: quoted, state: "ready" }]);
  });

  test(platform + " v2 recovers the original discounted payment and receipt exactly once", async t => {
    const restart = pricedLedger(t, platform);
    let ledger = restart();
    ledger.begin(request);
    assert.throws(() => ledger.accept({ ...quoted, savings: 999 }));
    ledger.accept(quoted);
    assert.throws(() => ledger.sell(key, 5124, () => payment.at));
    ledger.sell(key, payment.cash, () => payment.at);

    ledger = restart();
    const pending = { key, request, ticket: quoted, payment, state: "pending" };
    assert.deepEqual(ledger.list(), [pending]);
    assert.throws(() => ledger.sell(key, payment.cash, () => payment.at));
    assert.throws(() => ledger.posted({ ...posted, total: 5126, change: 874 }));
    assert.deepEqual(ledger.list(), [pending]);

    const calls = [];
    const sync = () => offlineCash.reconcile(ledger, assert.fail, async (path, body) => {
      calls.push(path);
      if (path === "upload") {
        assert.deepEqual(body, payment);
        return posted;
      }
      assert.deepEqual(body, { key, saleId: 2 });
      if (calls.length === 2) throw Error("lost resolution");
      return confirmed;
    }, () => false);
    await assert.rejects(sync(), /lost resolution/);
    ledger = restart();
    const acknowledged = { ...pending, receipt: posted, state: "ack" };
    assert.deepEqual(ledger.list(), [acknowledged]);
    await sync();
    ledger = restart();
    await sync();
    assert.deepEqual(calls, ["upload", "resolve", "resolve"]);
    assert.throws(() => ledger.begin(request));
    assert.throws(() => ledger.finish(confirmed));
    assert.deepEqual(ledger.list(), [{ ...acknowledged, state: "confirmed" }]);
  });
}
