import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { pool } from "../db/schema/index.js";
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
    await assert.rejects(pullRevision(scope,async req=>{fetched.push(req.page);return mock(req);},async(table,_keys,_rows,c)=>{
      if(table==="units") throw new Error("interrupted apply");
      await c.query("UPDATE store_revision SET revision=99 WHERE business_id=-244");
      return 1;
    },noCustomers),/interrupted apply/);
    assert.deepEqual(fetched,[0,1,1]);
    assert.equal(await cursor(),0);
    assert.equal(await pullRevision(scope,async()=>assert.fail(),async()=>1,noCustomers),true);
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
    await assert.rejects(pullRevision(scope,async req=>mock(req),async()=>1,noCustomers),/Pending stock effect/);
    assert.equal(await cursor(),1);
    await pool.query("DELETE FROM stock_effects WHERE business_id=-244");
    assert.equal(await pullRevision(scope,async req=>mock(req),async()=>1,noCustomers),true);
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
    await entered;
    try {
      assert.equal(await pullRevision(scope,async req=>mock(req),writer,noCustomers),true);
    } finally { release(); }
    await assert.rejects(delayed,/revision changed/);
    assert.equal(writes,2);
    assert.equal(await cursor(),3);
  });
});
