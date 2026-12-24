import { test } from "node:test";
import assert from "node:assert/strict";
import { journal } from "../src/platform/cash.ts";
import { registerLookup } from "../src/platform/register/lookup.ts";
import { registerTenders } from "../src/platform/register/tenders.ts";
import { verifiedCash } from "../src/platform/register/verifiedCash.ts";
import { grant, open, ticket } from "./allowance-fixture.mjs";

test("catalog refresh uses the current tracking permission and preserves exact barcode searches", async () => {
  let tracking = false;
  const requests = [];
  const response = { items: [{ id: 7 }], more: true };
  const api = registerLookup(async path => {
    requests.push(path);
    return response;
  }, () => tracking);
  assert.equal(await api.catalog(" Tea & milk "), response);
  tracking = true;
  await api.catalog(" 00+7/# ", true, 9);
  tracking = false;
  await api.catalog("tea&tracked=1");
  await api.customers(" A + B ");
  assert.deepEqual(requests, [
    "catalog?q=Tea%20%26%20milk&after=0",
    "catalog?scan=00%2B7%2F%23&after=9&tracked=1",
    "catalog?q=tea%26tracked%3D1&after=0",
    "customers?q=A%20%2B%20B",
  ]);
});

test("history, repeat purchase and stock lookup keep the original shift, cursor and variant", async () => {
  const api = registerLookup(async (path, body) => [path, body], () => true);
  assert.deepEqual(await api.customerDetails(11, 22, 33), ["customer", { customerId: 11, shiftId: 22, before: 33 }]);
  assert.deepEqual(await api.repeatProduct(11, 22, 44), ["customer", { customerId: 11, shiftId: 22, variantId: 44 }]);
  assert.deepEqual(await api.quickItem(22, 44), ["quick", { action: "pick", shiftId: 22, variantId: 44 }]);
  assert.deepEqual(await api.tracking(44, "serial", "SN-01", 55), [
    "tracking", { variantId: 44, kind: "serial", q: "SN-01", after: 55 },
  ]);
  assert.deepEqual(await api.zones(22), ["delivery-zones", { shiftId: 22 }]);
  assert.deepEqual(await api.bundles(22), ["bundles", { shiftId: 22 }]);
});

test("quotes carry tracked pack sizes, pricing, delivery and exact fractional quantities", async () => {
  const api = registerTenders(async (path, body) => [path, body], {}, assert.fail, assert.fail);
  const unit = { id: 5, label: "box", factor: 2 };
  const priceOverride = { unitPrice: 11, reason: "clearance" };
  const discount = { type: "fixed", value: 1 };
  const serialNumbers = ["SN-01", "SN-02"];
  const delivery = { zoneId: 1, name: "Demo", phone: "123", address: "Lab", instructions: "" };
  const charges = [{ label: "Packing", amount: 3 }];
  const result = await api.quote(11, 33, [
    { variantId: 1, unit, quantity: 1, batchId: 7, batchScan: "LOT-7", priceOverride },
    { variantId: 2, unit, quantity: 1, serialNumbers, discount },
    { variantId: 3, unit, quantity: 2 },
    { variantId: 4, unit: { id: null, label: "kg", factor: 1 }, quantity: 0.375, soldByWeight: true },
  ], { couponCode: "DEMO" }, { delivery, charges });
  assert.deepEqual(result, ["quote", {
    shiftId: 11, customerId: 33, couponCode: "DEMO", delivery, charges,
    items: [
      { variantId: 1, uomConversionId: 5, quantity: 1, trackedPackSize: 2, batchId: 7, batchScan: "LOT-7", priceOverride },
      { variantId: 2, uomConversionId: 5, quantity: 1, trackedPackSize: 2, serialNumbers, discount },
      { variantId: 3, uomConversionId: 5, quantity: 2 },
      { variantId: 4, uomConversionId: null, quantity: 0.375 },
    ],
  }]);
});

const quote = { key: "sale-1", value: "cart", signature: "proof", total: 45, deliveryFee: 5 };
const receipt = {
  key: quote.key, invoice: "INV-1", cash: 50, total: 45, change: 5, deliveryFee: 5,
  items: [{ name: "Tea", unit: "box", quantity: 1, total: 40 }],
};
const rejected = Error("declined");
const expired = Error("expired");
const rejectionReason = error => error === expired ? "expired" : error === rejected ? "rejected" : undefined;

test("a lost payment reply survives restart and only a matching receipt resolves the retry", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "register");
  const first = Promise.withResolvers();
  const requests = [];
  let clears = 0;
  const api = registerTenders((path, body) => {
    assert.equal(clears, 1);
    assert.deepEqual(cash.state(), { ...quote, cash: 50 });
    requests.push([path, body]);
    return first.promise;
  }, cash, () => clears++, rejectionReason);
  const payment = api.charge(quote, 50);
  await assert.rejects(api.retry(), /current payment/);
  first.reject(Error("connection lost"));
  await assert.rejects(payment, /connection lost/);
  assert.throws(() => journal(sqlite, "other").state(), /another cashier/);

  const restored = journal(sqlite, "register");
  const replies = [rejected, { ...receipt, deliveryFee: 4 }, receipt];
  const afterRestart = registerTenders(async (path, body) => {
    requests.push([path, body]);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  }, restored, assert.fail, rejectionReason);
  await assert.rejects(afterRestart.retry(), /declined/);
  await assert.rejects(afterRestart.retry(), /original receipt/);
  assert.deepEqual(restored.state(), { ...quote, cash: 50 });
  assert.deepEqual(await afterRestart.retry(), receipt);
  assert.equal(restored.state(), null);
  assert.deepEqual(restored.recent(), [receipt]);
  assert.throws(() => afterRestart.retry(), /saved receipt/);
  assert.deepEqual(requests, Array(4).fill(["pay", { value: "cart", signature: "proof", cash: 50 }]));
});

test("initial rejection and confirmed expiry release the tender without recording a sale", async t => {
  const { sqlite, db } = open();
  t.after(() => db.close());
  const cash = journal(sqlite, "register");
  const errors = [rejected, Error("offline"), expired];
  const api = registerTenders(async () => { throw errors.shift(); }, cash, () => {}, rejectionReason);
  await assert.rejects(api.charge(quote, 50), /declined/);
  assert.equal(cash.state(), null);
  await assert.rejects(api.charge(quote, 50), /offline/);
  assert.equal(cash.state().key, quote.key);
  await assert.rejects(api.retry(), /expired/);
  assert.equal(cash.state(), null);
  assert.deepEqual(cash.recent(), []);
});

for (const change of ["register", "shift", "pending tender"]) {
  test("offline debit stops if the " + change + " changes during vault verification", async t => {
    const store = open();
    t.after(() => store.db.close());
    const ledger = store.ledger();
    const local = journal(store.sqlite, "a");
    grant(ledger);
    const ready = ledger.list();
    const active = { scope: "a", shift: ticket.shiftId };
    const vault = Promise.withResolvers();
    let checking = false;
    const args = {
      scope: "a", active, local, ledger, key: ticket.key, cash: 6000, now: () => 1100,
      verify: () => { checking = true; return vault.promise; },
    };
    const payment = verifiedCash(args);
    assert.equal(checking, true);
    assert.equal(store.remaining(), ticket.poisha);
    if (change === "register") active.scope = "other";
    if (change === "shift") active.shift++;
    if (change === "pending tender") local.freeze(quote, 50);
    vault.resolve();
    await assert.rejects(payment, /original register and shift/);
    assert.deepEqual(ledger.list(), ready);
    assert.equal(store.remaining(), ticket.poisha);
    if (change === "pending tender") {
      assert.deepEqual(local.state(), { ...quote, cash: 50 });
      local.reject(quote.key);
    }

    // Once the original context is restored, only one debit can succeed.
    active.scope = "a";
    active.shift = ticket.shiftId;
    await verifiedCash(args);
    assert.equal(store.remaining(), 0);
    assert.equal(ledger.list()[0].state, "pending");
    await assert.rejects(verifiedCash(args));
    assert.equal(ledger.list().length, 1);
  });
}
