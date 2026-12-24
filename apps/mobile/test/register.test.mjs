import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cashScope,
  journal,
  adjust,
  repeatItem,
  basketQuantity,
  trackedRow,
  trackingLabel,
  canAdd,
  amount,
  receiptText,
} from "../src/platform/cash.ts";

test("Buy again adds one current base unit without copying a pack or its earlier price",()=>{
  const product={id:7,name:"Tea",sku:"T-7",unit:"pc",price:15,tracking:"none"};
  const pack={variantId:7,name:"Tea pack",unit:{id:4,label:"box",factor:6},quantity:2};
  const added=repeatItem([pack],7,product);
  assert.deepEqual(added,[pack,{variantId:7,name:"Tea · T-7",unit:{id:null,label:"pc",factor:1},quantity:1}]);
  assert.equal(repeatItem(added,7,product)[1].quantity,2);
  assert.equal(added[1].quantity,1);
});

test("Buy again rejects stale choices, tracked rows and exhausted cart limits",()=>{
  const product={id:7,name:"Tea",sku:"T-7",unit:"pc",tracking:"none"};
  const row=repeatItem([],7,product)[0];
  assert.equal(repeatItem([],8,product),null);
  for(const tracking of ["batch","serial",undefined])
    assert.equal(repeatItem([],7,{...product,tracking}),null);
  assert.equal(repeatItem([{...row,batchId:3}],7,product),null);
  assert.equal(repeatItem([{...row,quantity:99999}],7,product),null);
  assert.equal(repeatItem(Array.from({length:100},(_,i)=>({...row,variantId:i+8})),7,product),null);
});

const station = {
  platform: "android",
  installationId: "a",
  destination: "b",
  userId: 2,
  businessId: 3,
  locationId: 4,
  terminalId: 5,
};
const origin = "https://pilot.example";
const scope = cashScope(origin, station);
const quote = {
  value: "signed cart",
  signature: "server proof",
  key: "first",
  total: 65,
};
const receipt = {
  key: "first",
  invoice: "INV-1",
  date: "2026-12-15T10:00:00Z",
  business: "Demo",
  currency: "BDT",
  total: 65,
  cash: 70,
  change: 5,
  vat: 0,
  discount: 0,
  items: [
    { name: "Tea", quantity: 1, unit: "box", total: 55 },
    { name: "Tea", quantity: 1, unit: "pc", total: 10 },
  ],
};

function database(path = ":memory:") {
  const db = new DatabaseSync(path);
  return {
    execSync: (q) => db.exec(q),
    runSync: (q, ...args) => db.prepare(q).run(...args),
    getAllSync: (q, ...args) => db.prepare(q).all(...args),
    close: () => db.close(),
  };
}
test("tracked packages select whole sets of serials and check the lot in pieces",()=>{
  const pack={id:5,label:"box",factor:2};
  const v={id:3,name:"Tin",unit:"pc",sku:"T",tracking:"batch",packs:[pack]};
  const lot={batchId:7,batch:"Second",available:3};
  assert.equal(trackedRow(v,[],lot,1,pack).unit.factor,2);
  assert.throws(()=>trackedRow(v,[],lot,2,pack));
  assert.throws(()=>trackedRow(v,[],lot,1,{...pack,factor:1}));
  const mug={...v,tracking:"serial"};
  assert.throws(()=>trackedRow(mug,["a"],undefined,1,pack));
  assert.equal(trackedRow(mug,["a","b","c","d"],undefined,1,pack).quantity,2);
});

test("tracked lines preserve exact lots and never change serial counts via plus or minus", () => {
  const v={id:5,name:"Test",unit:"pc",sku:"X",tracking:"batch"};
  const lot={id:4,batchId:4,batch:"LOT-4",available:2};
  assert.throws(()=>trackedRow(v,[],lot,3));
  assert.throws(()=>trackedRow(v,[],lot,0));
  const batch=trackedRow(v,[],lot,2);
  assert.equal(batch.batchId,4);
  assert.match(trackingLabel(batch), /LOT-4/);
  const product={...v,tracking:"serial"};
  assert.throws(()=>trackedRow(product,["a","a"]));
  assert.throws(()=>trackedRow(product,[]));
  const row=trackedRow(product,["a","b"]);
  assert.equal(row.quantity,2);
  assert.equal(trackingLabel(row),"a, b");
  assert.equal(adjust([row],row,-1)[0].quantity,2);
  assert.equal(adjust([row],row,1)[0].quantity,2);
});

test("editing quantities respects register limits, including Bengali numerals", () => {
  assert.equal(basketQuantity("১২"), 12);
  assert.equal(basketQuantity("99999"), 99999);
  assert.equal(basketQuantity("০.৩৭৫", true), 0.375);
  assert.equal(basketQuantity("0.001", true), 0.001);
  for (const value of ["0.375", "০.৩৭৫"]) assert.equal(basketQuantity(value), null);
  for (const value of ["0.000", "0.0001", "99999.001", "-0.5", "1e-3", "0,375"])
    assert.equal(basketQuantity(value, true), null);
  for (const value of ["", "0", "0002", "-2", "2.1", "1e3", "100000", " 5"])
    assert.equal(basketQuantity(value), null);
  const item = {variantId: 1, name: "Tea", unit: {id: null, label: "pc", factor: 1}};
  const rows = Array.from({length: 100}, (_, i) => ({...item, variantId:i+1, quantity:1}));
  assert.equal(canAdd(rows, 1, null), true);
  assert.equal(canAdd(rows, 1, 2), false);
  assert.equal(adjust(rows, {...item, variantId:101}, 1), rows);
  assert.equal(canAdd(adjust(rows, item, 99998), 1, null), false);
  assert.equal(adjust(rows, item, -1).length, 99);
});

test("recent cash receipts exclude pending sales and other users or registers", () => {
  const db = database();
  try {
    const j = journal(db, scope);
    for (let i = 1; i <= 22; i++) {
      const key = String(i);
      j.freeze({...quote,key},70);
      j.confirm({...receipt,key,invoice:"INV-"+i});
    }
    j.freeze(quote,70);
    assert.deepEqual(j.recent().map(r => r.invoice), Array.from({length:20}, (_,i) => "INV-"+(22-i)));
    for (const changed of [{userId:3}, {terminalId:6}, {locationId:5}])
      assert.deepEqual(journal(db, cashScope(origin, {...station,...changed})).recent(), []);
    assert.equal(j.state().key, quote.key);
  } finally {
    db.close();
  }
});

test("box and piece separate even for one variant", () => {
  const pc = {
    variantId: 1,
    name: "Tea",
    unit: { id: null, label: "pc", factor: 1 },
  };
  const box = { ...pc, unit: { id: 7, label: "box", factor: 6 } };
  const cart = adjust(adjust(adjust([], pc, 1), box, 1), box, 1);
  assert.deepEqual(
    cart.map((r) => r.quantity),
    [1, 2],
  );
  assert.deepEqual(adjust(cart, pc, -1), [{ ...box, quantity: 2 }]);
});
test("decimal keypad preserves poisha and blocks invalid tenders", () => {
  assert.equal(amount("0.05"), 0.05);
  for (const input of ["", "1.001", "-1", "100000000", "1e2"])
    assert.throws(() => amount(input));
  const db = database();
  const j = journal(db, scope);
  for (const n of [64, 65.111, NaN, Infinity])
    assert.throws(() => j.freeze(quote, n));
  assert.equal(j.state(), null);
  db.close();
});
test("only matching fees can confirm delivery, including free delivery",()=>{
  for (const deliveryFee of [0,10]) {
    const db=database(), j=journal(db,scope);
    const charges=[{label:"Packing",amount:5}];
    const total=quote.total+deliveryFee+5;
    j.freeze({...quote,total,deliveryFee,charges},90);
    const confirmed={...receipt,cash:90,total,change:90-total,deliveryFee,charges};
    assert.throws(()=>j.confirm({...confirmed,deliveryFee:undefined}));
    assert.throws(()=>j.confirm({...confirmed,charges:[{label:"Other",amount:5}]}));
    assert.equal(j.state().deliveryFee,deliveryFee);
    j.confirm(confirmed);
    assert.match(receiptText(j.last(),false),/Packing  5.00/);
    assert.match(receiptText(j.last(),true),/ডেলিভারি/);
    db.close();
  }
});
test("a restart recovers the exact tender and prevents a second payment until verified", () => {
  const dir = mkdtempSync(join(tmpdir(), "ez-cash-"));
  const path = join(dir, "till.db");
  let db = database(path);
  try {
    const payment = journal(db, scope).freeze(quote, 70);
    db.close();
    db = database(path);
    const reopened = journal(db, scope);
    assert.deepEqual(reopened.state(), payment);
    assert.throws(() => reopened.freeze({ ...quote, key: "new" }, 70));
    for (const bad of [
      { key: "other" },
      { cash: 65 },
      { total: 60 },
      { invoice: "" },
      { change: 0 },
      { items: [] },
    ]) {
      assert.throws(() => reopened.confirm({ ...receipt, ...bad }));
      assert.deepEqual(reopened.state(), payment);
    }
    reopened.confirm(receipt);
    assert.equal(reopened.state(), null);
    assert.deepEqual(reopened.last(), receipt);
    assert.throws(() => reopened.freeze(quote, 70));
    assert.match(receiptText(reopened.last(), true), /ফেরত  5.00/);
    assert.match(receiptText(reopened.last(), false), /1 box · 55.00/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
test("an unresolved checkout belongs only to its original destination, shift proof and actor", () => {
  const db = database();
  const original = journal(db, scope);
  original.freeze(quote, 70);
  for (const field of [
    "businessId",
    "locationId",
    "terminalId",
    "userId",
    "installationId",
    "destination",
  ]) {
    const other = journal(
      db,
      cashScope(origin, { ...station, [field]: station[field] + 1 }),
    );
    assert.throws(() => other.state());
    other.reject(quote.key);
    assert.equal(other.last(), null);
  }
  assert.throws(() => journal(db, cashScope(origin + "2", station)).state());
  assert.equal(original.state().key, quote.key);
  original.reject("other");
  assert.ok(original.state());
  original.reject(quote.key);
  assert.equal(original.state(), null);
  db.close();
});
test("a storage failure cannot turn a missing write into a successful payment", () => {
  const db = database();
  const j = journal(db, scope);
  db.execSync("PRAGMA query_only=ON");
  assert.throws(() => j.freeze(quote, 70));
  assert.equal(j.state(), null);
  db.execSync("PRAGMA query_only=OFF");
  j.freeze(quote, 70);
  db.execSync("PRAGMA query_only=ON");
  assert.throws(() => j.confirm(receipt));
  assert.equal(j.state().key, quote.key);
  assert.equal(j.last(), null);
  db.close();
});
