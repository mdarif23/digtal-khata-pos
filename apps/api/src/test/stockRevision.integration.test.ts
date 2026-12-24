import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { pool } from "../db/schema/index.js";
import { backlog } from "../sync/backlog.js";
import { pullRevision,verifyPage } from "../sync/applyStock.js";
import { stream,type Change,type PageRequest } from "../sync/stockFeed.js";
import { sha256OfJson } from "../utils/canonicalJson.js";

const run=process.env.INTEGRATION_TESTS==="1" && !!process.env.DATABASE_URL;
const scope={businessId:-244,locationId:-244,generation:2};
const pages:Change[][]=[[{table:"brands",row:{id:123,business_id:-244}}],[{table:"units",row:{id:9,business_id:-244}}]];
const mock=(req:PageRequest)=>({
  manifest:{...scope,stream,requestId:req.requestId,cursor:req.cursor,revision:req.cursor+1,repair:req.repair,
    count:2,hashes:pages.map(sha256OfJson)},contents:pages[req.page]!,
});
describe("managed stock revisions",{skip:!run,concurrency:1},()=>{
  let verified=false;
  async function reset() {
    if (!verified) return;
    for (const table of ["stock_pages","stock_stage","store_revision","sync_outbox","stock_effects"]) {
      await pool.query("DELETE FROM "+table+" WHERE business_id=-244");
    }
  }
  before(async()=>{
    assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name,"ezpos_test");
    verified=true;
    await reset();
  });
  after(async()=>{await reset();await pool.end();});
  const cursor=async()=>Number((await pool.query("SELECT revision FROM store_revision WHERE business_id=-244")).rows[0]?.revision);
  const noCustomers=async()=>{};
  // Unrelated suites write to the same stock tables. NOWAIT can legitimately
  // defer the apply step even for an isolated business. Keep every assertion
  // about intentional deferral on the first attempt, without this helper.
  async function applyWhenIdle(...args: Parameters<typeof pullRevision>) {
    const deadline = performance.now() + 5000;
    while (!await pullRevision(...args)) {
      if (performance.now() >= deadline) assert.fail("Stock revision stayed deferred for 5s");
      await delay(25);
    }
    return true;
  }
  it("counts delayed and review sales independently of customer results and other scopes", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO sync_outbox
        (event_id,business_id,location_id,generation,kind,local_id,entity_id,seq,document,state,next_attempt)
        SELECT gen_random_uuid(),b,l,2,k,id,gen_random_uuid(),nextval('sync_event_sequence'),'{}',s,now()+interval '1 day'
        FROM (VALUES (-244,-244,'sale',1,'pending'),(-244,-244,'sale',2,'needs_review'),
          (-244,-244,'customer',3,'pending'),(-244,-245,'sale',4,'pending'),
          (-245,-244,'sale',5,'pending')) t(b,l,k,id,s)`);
      const before = await backlog(c,-244,-244);
      assert.equal(before.pending, 2);
      assert.equal(before.review, 1);
      assert.equal(before.customers, 1);
      assert.equal(before.outstanding, 3);
      await c.query("UPDATE sync_outbox SET state='acknowledged',receipt='{}' WHERE business_id=-244 AND kind='customer'");
      const after = await backlog(c,-244,-244);
      assert.equal(after.pending, 2);
      assert.equal(after.outstanding, 2);
      assert.ok(after.blocked);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
  it("rejects corrupted contents and a different generation before applying",()=>{
    const req={page:0,cursor:0,requestId:randomUUID(),repair:false};
    assert.throws(()=>verifyPage(scope,req,{...mock(req),contents:[]}),/verification/);
    assert.throws(()=>verifyPage({...scope,generation:3},req,mock(req)),/verification/);
  });
  it("resumes a verified page and rolls back both applied changes and cursor on failure",async()=>{
    const fetched:number[]=[];
    await assert.rejects(pullRevision(scope,async req=>{
      fetched.push(req.page);
      if(req.page===1) throw new Error("disconnected");
      return mock(req);
    },async()=>assert.fail(),noCustomers),/disconnected/);
    assert.equal(await cursor(),0);
    await assert.rejects(applyWhenIdle(scope,async req=>{fetched.push(req.page);return mock(req);},async(table,_keys,_rows,c)=>{
      if(table==="units") throw new Error("interrupted apply");
      await c.query("UPDATE store_revision SET revision=99 WHERE business_id=-244");
      return 1;
    },noCustomers),/interrupted apply/);
    assert.deepEqual(fetched,[0,1,1]);
    assert.equal(await cursor(),0);
    assert.equal(await applyWhenIdle(scope,async()=>assert.fail(),async()=>1,noCustomers),true);
    assert.equal(await cursor(),1);
  });
  it("discards an in-flight revision and gates forced repair behind all 201 receipts",async()=>{
    const applied=await pullRevision(scope,async req=>{
      if(req.page===1) await pool.query(`INSERT INTO sync_outbox(event_id,business_id,location_id,generation,kind,local_id,entity_id,seq,document)
        SELECT gen_random_uuid(),-244,-244,2,'sale',i,gen_random_uuid(),nextval('sync_event_sequence'),'{}' FROM generate_series(1,201)i`);
      return mock(req);
    },async()=>assert.fail(),noCustomers);
    assert.equal(applied,false);
    await pool.query("UPDATE store_revision SET repair=true WHERE business_id=-244");
    await pool.query("UPDATE sync_outbox SET receipt='{}',state='acknowledged' WHERE business_id=-244 AND local_id<=200");
    assert.equal(await pullRevision(scope,async()=>assert.fail(),async()=>assert.fail(),noCustomers),false);
    assert.equal(await cursor(),1);
    await pool.query("DELETE FROM sync_outbox WHERE business_id=-244");
    await pool.query("INSERT INTO stock_effects(business_id,location_id,variant_id,delta) VALUES(-244,-244,1,-1)");
    await assert.rejects(applyWhenIdle(scope,async req=>mock(req),async()=>1,noCustomers),/Pending stock effect/);
    assert.equal(await cursor(),1);
    await pool.query("DELETE FROM stock_effects WHERE business_id=-244");
    assert.equal(await applyWhenIdle(scope,async req=>mock(req),async()=>1,noCustomers),true);
    assert.equal(await cursor(),2);
  });

  it("allows one commit when two workers finish the same revision",async()=>{
    let firstReady!:()=>void;
    let release!:()=>void;
    const entered=new Promise<void>(resolve=>{firstReady=resolve;});
    const blocked=new Promise<void>(resolve=>{release=resolve;});
    let writes=0;
    const writer=async()=>{writes++;return 1;};
    const delayed=pullRevision(scope,async req=>{
      if(req.page===1) { firstReady();await blocked; }
      return mock(req);
    },writer,noCustomers);
    try {
      await Promise.race([
        entered,
        delayed.then(() => assert.fail("First worker finished before requesting page 1")),
      ]);
      assert.equal(await applyWhenIdle(scope,async req=>mock(req),writer,noCustomers),true);
    } finally {
      release();
      // Even when the competing worker fails, finish before the next fixture.
      await Promise.allSettled([delayed]);
    }
    await assert.rejects(delayed,/revision changed/);
    assert.equal(writes,2);
    assert.equal(await cursor(),3);
  });

  it("recovers damaged staging and an evicted cloud publication without moving the safe cursor",async()=>{
    const fail=async()=>{throw new Error("stop before apply");};
    await assert.rejects(applyWhenIdle(scope,async req=>mock(req),fail,noCustomers),/stop before apply/);
    await pool.query("UPDATE stock_pages SET contents='[]' WHERE business_id=-244 AND page=1");
    let stale="";
    await assert.rejects(pullRevision(scope,async req=>{
      assert.equal(req.page,1);
      stale=req.requestId;
      throw Object.assign(new Error("evicted"),{status:409});
    },fail,noCustomers),/evicted/);
    assert.equal(await cursor(),3);
    await assert.rejects(applyWhenIdle(scope,async req=>{
      assert.notEqual(req.requestId,stale);
      assert.equal(req.cursor,3);
      return mock(req);
    },fail,noCustomers),/stop before apply/);
    await pool.query("DELETE FROM stock_pages WHERE business_id=-244 AND page=0");
    const seen:number[]=[];
    await assert.rejects(applyWhenIdle(scope,async req=>{
      seen.push(req.page);
      return mock(req);
    },fail,noCustomers),/stop before apply/);
    assert.deepEqual(seen,[0,1]);
    assert.equal(await cursor(),3);
    await pool.query("DELETE FROM stock_stage WHERE business_id=-244");
  });

  it("defers for a non-checkout stock writer and resumes after it leaves", async () => {
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      const applied = await pullRevision(scope, async req => {
        await writer.query("LOCK TABLE inventory_batches IN ROW EXCLUSIVE MODE");
        return mock(req);
      }, async () => 1, noCustomers);
      assert.equal(applied, false);
      assert.equal(await cursor(), 3);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
    assert.equal(await applyWhenIdle(scope, async req => mock(req), async () => 1, noCustomers), true);
    assert.equal(await cursor(), 4);
  });
});
