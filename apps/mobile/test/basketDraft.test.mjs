import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, basket } from "./allowance-fixture.mjs";
import { basketDraft, plainRows } from "../src/platform/basketDraft.ts";
import { journal } from "../src/platform/cash.ts";
import { phoneCounter } from "../src/platform/counter.ts";
import { trades } from "../src/platform/trade.ts";

const tea = { variantId: 1, name: "Tea", quantity: 2, unit: { id: null, factor: 1, label: "pc" } };
const sugar = { ...tea, variantId: 2, name: "Sugar", soldByWeight: true, quantity: 0.375 };
const quote = { key: "cash-key", value: "quote", signature: "proof", total: 10 };
const receipt = { key: quote.key, invoice: "INV-1", cash: 10, total: 10, change: 0, items: [{}] };
const lost = async () => { throw Error("lost reply"); };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "android-draft-"));
  const path = join(root, "lab.db");
  let local = open(path);
  t.after(() => { local.db.close(); rmSync(root, { recursive: true, force: true }); });
  function connect(scope="a", legacy=false) {
    const cash = journal(local.sqlite, scope);
    const offline = local.ledger(scope);
    const trade = trades(local.sqlite, scope, () => "trade-key", lost, () => false, () => false);
    const counter = phoneCounter(local.sqlite, scope, () => "counter-key", lost, () => false);
    const draft = legacy ? undefined : basketDraft(local.sqlite, scope);
    return { cash, offline, trade, counter, draft, db: local.db };
  }
  return {
    connect,
    restart(scope="a", legacy=false) {
      local.db.close();
      local = open(path);
      return connect(scope,legacy);
    },
  };
}

test("only original cashier, destination, terminal and shift can recover a base-unit draft", (t) => {
  const lab=fixture(t);
  const first=lab.connect();
  assert.equal(first.draft.save(2,[{...tea, customer:"private", price:999},sugar],true),true);
  const body=first.db.prepare("SELECT body FROM mobile_draft_v1").get().body;
  assert.doesNotMatch(body,/customer|private|price|999/);
  assert.equal(lab.restart("b").draft.load(2),null);
  const next=lab.restart();
  assert.equal(next.draft.load(3),null);
  assert.deepEqual(next.draft.load(2).rows,[tea,sugar]);
  assert.deepEqual(next.offline.list(),[]);
  assert.equal(next.cash.state(),null);
  next.draft.clear();
  assert.equal(lab.restart().draft.load(2),null);
});

test("reopening the same shift cannot resurrect an earlier unpaid basket", (t) => {
  const lab = fixture(t);
  const opened = "2026-12-23T10:00:00.000Z";
  const reopened = "2026-12-23T11:00:00.000Z";
  lab.connect().draft.save(2,[tea],true,opened);
  const {draft} = lab.restart();
  assert.equal(draft.load(2,reopened),null);
  assert.equal(draft.load(2),null);
  assert.deepEqual(draft.load(2,opened).rows,[tea]);
  draft.save(2,[sugar],true);
  assert.equal(draft.load(2,reopened),null);
});

test("adjustments, a selected buyer, tracking, mixed packs and invalid quantities fail closed", (t) => {
  const {draft,db}=fixture(t).connect();
  for(const r of [
    {...tea,serialNumbers:["s1"]}, {...tea,batchId:3}, {...tea,quantity:1.25},
    {...sugar,quantity:0.0001}, {...tea,discount:{value:1}}, {...tea,priceOverride:{unitPrice:1}},
    {...tea,unit:{...tea.unit,id:1,factor:2}}, {...tea,quantity:"2"}, {...tea,quantity:NaN},
  ]) assert.equal(plainRows([r]),null);
  assert.equal(plainRows([tea,tea]),null);
  draft.save(2,[tea],true);
  assert.equal(draft.save(2,[tea],false),false);
  assert.equal(draft.load(2),null);
  draft.save(2,[tea],true);
  db.exec("UPDATE mobile_draft_v1 SET body='[null]'");
  assert.throws(()=>draft.load(2),/saved draft/);
});

test("an earlier reader freezing cash retires the draft atomically before a reply", (t)=>{
  const lab=fixture(t);
  const first=lab.connect();
  first.draft.save(2,[tea],true);
  lab.connect("b").draft.save(2,[sugar],true);
  const legacy=lab.restart("a",true);
  legacy.cash.freeze(quote,10);
  const recovered=lab.restart();
  assert.equal(recovered.draft.load(2),null);
  assert.equal(recovered.cash.state().key,quote.key);
  recovered.cash.confirm(receipt);
  const done=lab.restart();
  assert.equal(done.draft.load(2),null);
  assert.equal(done.cash.last().invoice,receipt.invoice);
  assert.deepEqual(lab.connect("b").draft.load(2).rows,[sugar]);
});

test("failed freeze preserves the unpaid draft and rollback to an older reader", (t)=>{
  const lab=fixture(t);
  const first=lab.connect();
  first.draft.save(2,[tea],true);
  first.db.exec("PRAGMA query_only=ON");
  assert.throws(()=>first.cash.freeze(quote,10));
  assert.throws(()=>first.draft.save(2,[sugar],true));
  const next=lab.restart();
  assert.equal(next.cash.state(),null);
  assert.deepEqual(next.draft.load(2).rows,[tea]);
  next.db.exec("BEGIN IMMEDIATE");
  next.cash.freeze(quote,10);
  assert.equal(next.draft.load(2),null);
  next.db.exec("ROLLBACK");
  assert.deepEqual(lab.restart().draft.load(2).rows,[tea]);
});

test("offline reservation, counter handoff and trade journals supersede local drafts",async (t)=>{
  const lab=fixture(t);
  let live=lab.connect();
  live.draft.save(2,[tea],true);
  live.offline.begin(basket);
  live=lab.restart();
  assert.equal(live.draft.load(2),null);
  assert.equal(live.offline.list()[0].state,"request");
  live.draft.save(2,[tea],true);
  await assert.rejects(live.counter.hold([tea]),/lost reply/);
  live=lab.restart();
  assert.equal(live.draft.load(2),null);
  assert.equal(live.counter.read().pending.id,"counter-key");
  live.draft.save(2,[tea],true);
  await assert.rejects(live.trade.write({
    action:"tenders",shiftId:2,items:[{variantId:1,quantity:2,uomConversionId:null}],
    total:10,cash:10,tenders:[],customerId:null,
  }),/lost reply/);
  live=lab.restart();
  assert.equal(live.draft.load(2),null);
  assert.equal(live.trade.read().pending.key,"trade-key");
});
