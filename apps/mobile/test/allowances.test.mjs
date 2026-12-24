import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  trustedClock,
  ticketScope,
  reconcile,
} from "../src/platform/allowances.ts";
import { open, grant, receipt, basket, ticket } from "./allowance-fixture.mjs";
import {snapshotPending} from "./recovery-fixture.mjs";
test("v2 rejects mismatched prices, offers and totals without spending the reservation", t=>{
  const {db,ledger}=open();
  t.after(()=>db.close());
  const local=ledger(), request={...basket,pricingVersion:2};
  const priced={...ticket,...request,priceRef:"approved",prices:"[[1,1,60]]",
    subtotal:6000,savings:1000,offers:[{name:"Tea",amount:1000}]};
  local.begin(request);
  for(const invalid of [{pricingVersion:undefined},{priceRef:""},{prices:"[[1,2,30]]"},
    {prices:"[[2,1,60]]"},{subtotal:5000},{savings:0},{offers:[]},{poisha:4999}]){
    assert.throws(()=>local.accept({...priced,...invalid}));
    assert.equal(local.list()[0].state,"request");
  }
  local.accept(priced);
  assert.throws(()=>local.sell("slot",4999,()=>1100));
  local.sell("slot",6000,()=>1100);
  assert.throws(()=>local.sell("slot",6000,()=>1100));
  assert.deepEqual(local.list()[0].payment,{key:"slot",cash:6000,at:1100,total:5000,priceRef:"approved"});
});

test("a WAL snapshot retains pending cash and requires the matching server receipt",async t=>{
 const local=await snapshotPending(t,basket,ticket,{key:"slot",cash:6000,at:1100});
 assert.throws(()=>local.posted({...receipt,total:receipt.total+1}));
 assert.equal(local.list()[0].state,"pending");
 local.posted(receipt);
 local.finish({key:"slot",state:"confirmed",saleId:receipt.saleId});
 assert.equal(local.list()[0].state,"confirmed");
 await reconcile(local,async()=>assert.fail(),async()=>assert.fail(),()=>false);
});

test("dropped upload and resolution responses retry only the outstanding step", async (t) => {
  const { db, ledger } = open();
  t.after(() => db.close());
  const l = ledger();
  grant(l);
  l.sell("slot", 6000, () => 1100);
  const calls = [];
  const sync = () =>
    reconcile(
      l,
      async () => assert.fail(),
      async (path, body) => {
        calls.push(path);
        if (path === "upload") {
          assert.deepEqual(body, { key: "slot", cash: 6000, at: 1100 });
          if (calls.length === 1) throw Error("lost invoice");
          return receipt;
        }
        assert.deepEqual(body, { key: "slot", saleId: 1 });
        if (calls.length === 3) throw Error("lost acknowledgement");
        return ok;
      },
      () => false,
    );
  await assert.rejects(sync(), /lost invoice/);
  assert.equal(l.list()[0].state, "pending");
  await assert.rejects(sync(), /lost acknowledgement/);
  assert.equal(l.list()[0].state, "ack");
  await sync();
  await sync();
  assert.deepEqual(calls, ["upload", "upload", "resolve", "resolve"]);
  assert.equal(l.list()[0].state, "confirmed");
});
test("a disputed sale stays pending while an independent return can finish", async (t) => {
  const { db, ledger } = open();
  t.after(() => db.close());
  const l = ledger();
  grant(l);
  l.sell("slot", 6000, () => 1100);
  grant(l, "other");
  l.surrender("other");
  const conflict = Error("price changed");
  await assert.rejects(
    reconcile(
      l,
      async () => assert.fail(),
      async (path, body) => {
        if (path === "upload") throw conflict;
        assert.deepEqual(body, { key: "other", saleId: null });
        return { ...body, state: "released" };
      },
      (e) => e === conflict,
    ),
    /price changed/,
  );
  assert.deepEqual(
    l.list().map((s) => s.state),
    ["pending"],
  );
});
test("an unknown reservation is recovered by its original request and cannot take payment yet", async (t) => {
  const { db, ledger } = open();
  t.after(() => db.close());
  const l = ledger();
  l.begin(basket);
  assert.throws(() => l.sell("slot", 6000, () => 1100));
  await reconcile(
    l,
    async (request) => {
      assert.deepEqual(request, basket);
      l.accept(ticket);
    },
    async () => assert.fail(),
    () => false,
  );
  assert.equal(l.list()[0].state, "ready");
});
const ok = { key: "slot", saleId: 1, state: "confirmed" };
test("S09 seven days offline preserve paid cash but never renew an expired basket", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-week-"));
  let restarted;
  t.after(() => {
    restarted?.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "ledger.sqlite");
  const original = open(path);
  const ledger = original.ledger();
  let saved;
  try {
    grant(ledger);
    grant(ledger, "unused");
    ledger.sell("slot", 6000, () => receipt.at);
    saved = ledger.list();
  } finally {
    original.db.close();
  }
  restarted = open(path);
  const local = restarted.ledger();
  const later = receipt.at + 7 * 24 * 60 * 60 * 1000;
  assert.ok(later > ticket.expires);
  assert.deepEqual(local.list(), saved);
  assert.throws(() => local.sell("unused", 5000, () => later));
  assert.throws(() => local.sell("slot", 6000, () => later));
  assert.deepEqual(local.list(), saved);
  assert.equal(restarted.db.prepare("SELECT count(*) n FROM android_sales").get().n, 1);
  assert.equal(restarted.db.prepare("SELECT remaining FROM android_budget WHERE op='unused'").get().remaining, 5000);
  local.surrender("unused");
  const calls = [];
  const sync = () => reconcile(local, async () => assert.fail(), async (route, body) => {
    calls.push([route, body.key]);
    if (route === "upload") {
      assert.deepEqual(body, { key: "slot", cash: 6000, at: receipt.at });
      return receipt;
    }
    if (body.key === "slot") return ok;
    assert.equal(body.saleId, null);
    return { ...body, state: "released" };
  }, () => false);
  await sync();
  await sync();
  assert.deepEqual(calls, [["upload", "slot"], ["resolve", "slot"], ["resolve", "unused"]]);
  assert.deepEqual(local.list().map(row => row.state), ["confirmed"]);
});
for (const stage of ["before", "debit", "insert", "pending", "ack"])
  test("abrupt process exit at " + stage, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ezpos-android-"));
    const file = join(dir, "till.db");
    const child = spawnSync(process.execPath, [
      "--experimental-strip-types",
      fileURLToPath(new URL("./allowance-crash.mjs", import.meta.url)),
      file,
      stage,
    ]);
    assert.equal(child.status, 42, child.stderr.toString());
    const { db, ledger, remaining } = open(file);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    const l = ledger();
    const [slot] = l.list();
    const committed = ["pending", "ack"].includes(stage);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM android_sales").get().n,
      Number(committed),
    );
    assert.equal(remaining(), committed ? 0 : 5000);
    assert.equal(slot.state, committed ? stage : "ready");
    if (!committed) l.sell("slot", 6000, () => 1100);
    assert.deepEqual(l.list()[0].payment, {
      key: "slot",
      cash: 6000,
      at: 1100,
    });
    assert.throws(() => l.sell("slot", 6000, () => 1100));
    if (stage !== "ack") l.posted(receipt);
    assert.deepEqual(l.list()[0].receipt, receipt);
    l.finish(ok);
    assert.throws(() => l.finish(ok));
    assert.throws(() => l.accept(ticket));
    assert.equal(l.list()[0].state, "confirmed");
  });
test("exact assignment, quantity, value and trusted time are mandatory", (t) => {
  const { db, ledger, remaining } = open();
  t.after(() => db.close());
  const s = {
    destination: "d",
    businessId: 1,
    locationId: 2,
    terminalId: 3,
    userId: 4,
    installationId: "i",
  };
  for (const k in s)
    assert.notEqual(ticketScope(s), ticketScope({ ...s, [k]: "other" }));
  const l = ledger();
  l.begin(basket);
  for (const change of [
    { poisha: 200001 },
    { poisha: 0 },
    { poisha: 0.5 },
    { expires: 14401001 },
    { issued: 2001 },
    { scope: "x" },
    { shiftId: 1 },
    { items: [{ variantId: 1, quantity: 2 }] },
  ])
    assert.throws(() => l.accept({ ...ticket, ...change }));
  l.accept(ticket);
  assert.deepEqual(ledger("b").list(), []);
  assert.throws(() => ledger("a", "other").sell("slot", 5000, () => 1100));
  for (const [cash, at] of [
    [4999, 1100],
    [5000.5, 1100],
    [6000, 999],
    [6000, 2000],
    [6000, NaN],
  ])
    assert.throws(() => l.sell("slot", cash, () => at));
  assert.equal(remaining(), 5000);
  db.exec("UPDATE android_budget SET units='[]'");
  assert.throws(() => l.sell("slot", 6000, () => 1100));
  assert.equal(remaining(), 5000);
});
test("value cannot refill on sale, return intent or lost acknowledgement", (t) => {
  const { db, ledger } = open();
  t.after(() => db.close());
  const l = ledger();
  for (let i = 0; i < 5; i++) grant(l, String(i), 200000);
  l.sell("0", 200000, () => 1100);
  l.surrender("1");
  assert.throws(() => l.sell("1", 200000, () => 1100));
  assert.throws(() => l.finish({ key: "1", state: "confirmed", saleId: null }));
  assert.throws(() => grant(l, "extra", 1));
  l.posted({ ...receipt, key: "0", total: 200000, cash: 200000, change: 0 });
  assert.throws(() => l.accept({ ...ticket, key: "extra", poisha: 1 }));
  l.finish({ key: "1", state: "released", saleId: null });
  assert.throws(() => grant(l, "1"));
  l.accept({ ...ticket, key: "extra", poisha: 1 });
});
test("upload order follows cash commit order and mismatched acknowledgements never clear a sale", (t) => {
  const { db, ledger } = open();
  t.after(() => db.close());
  const l = ledger();
  grant(l, "later");
  grant(l);
  l.sell("slot", 6000, () => 1100);
  l.sell("later", 5000, () => 1100);
  assert.deepEqual(
    l.list().map((r) => r.key),
    ["slot", "later"],
  );
  for (const change of [
    { invoice: " " },
    { saleId: 0 },
    { key: "unknown" },
    { cash: 5000 },
    { at: 1200 },
    { total: 5010 },
    { change: 0 },
  ])
    assert.throws(() => l.posted({ ...receipt, ...change }));
  assert.throws(() => l.surrender("slot"));
  assert.throws(() => l.finish(ok));
  l.posted(receipt);
  assert.throws(() => l.posted(receipt));
  assert.throws(() => l.finish({ ...ok, saleId: 2 }));
  l.finish(ok);
  assert.equal(l.list()[0].state, "confirmed");
});
test("unwritable or full storage rolls back stock, value and operation together", (t) => {
  const { db, ledger, remaining } = open();
  t.after(() => db.close());
  const l = ledger();
  grant(l);
  db.exec("PRAGMA query_only=ON");
  assert.throws(() => l.sell("slot", 6000, () => 1100));
  db.exec(
    "PRAGMA query_only=OFF; CREATE TRIGGER full BEFORE INSERT ON android_sales BEGIN SELECT RAISE(ABORT,'full'); END",
  );
  assert.throws(() => l.sell("slot", 6000, () => 1100), /full/);
  assert.equal(remaining(), 5000);
  assert.equal(l.list()[0].state, "ready");
});
test("unknown time, rollback, drift, expiry and logout latch until fresh verification", () => {
  let wall = 5000,
    mono = 20;
  const clock = trustedClock(
    () => wall,
    () => mono,
  );
  assert.throws(clock.now);
  clock.anchor(10, 1000, 2000);
  assert.equal(clock.now(), 1010);
  wall += 2;
  mono += 1;
  assert.equal(clock.now(), 1012);
  wall--;
  assert.throws(clock.now);
  wall++;
  assert.throws(clock.now);
  clock.anchor(mono, 1000, 9000);
  wall += 3000;
  assert.throws(clock.now);
  clock.anchor(mono, 1000, 1100);
  wall += 100;
  mono += 100;
  assert.throws(clock.now);
  clock.anchor(mono, 1000, 1100);
  clock.reset();
  assert.throws(clock.now);
});
