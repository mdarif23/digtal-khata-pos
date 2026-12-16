// Run after npm test --prefix ezPosDesktop builds the desktop SQLite journal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import desktop from "../ezPosDesktop/build/journal.cjs";
import {
  open,
  grant,
  receipt,
} from "../ezPosMobile/test/allowance-fixture.mjs";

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
