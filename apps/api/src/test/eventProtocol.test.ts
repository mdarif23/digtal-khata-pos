import { strict as assert } from "node:assert";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {deliveryFailure} from "../sync/deliveryPolicy.js";
import { batches, MAX_BYTES, MAX_COUNT, retryAfter, retryDelay } from "../sync/outbox.js";
import { matches, signEvent, validateEvent } from "../sync/protocol.js";

function event(sequence:number,address="") {
  const entityId=randomUUID();
  return { version:1, eventId:randomUUID(),entityId,businessId:1,locationId:1,agentId:2,generation:3,
    counterId:4,shiftId:null,userId:1,businessDate:"2026-12-14",recordedAt:"2026-12-14T00:00:00.000Z",
    sequence,reference:entityId,intent:"create",kind:"customer",dependencies:[],
    payload:{name:"Customer",phone:null,email:null,address}};
}

test("canonical digest includes scope, order, reference and content and survives JSONB key ordering",()=>{
  const body=event(1);
  const signed=signEvent(body);
  assert.equal(signEvent(Object.fromEntries(Object.entries(body).reverse())).digest,signed.digest);
  for (const change of [{sequence:2},{locationId:3},{generation:2},{reference:"other"},{payload:{...body.payload,name:"Other"}}]) {
    assert.throws(()=>validateEvent({...signed,...change}),/content changed/);
  }
  for(const invalid of [{...body,entityId:undefined},{...body,version:3},{...body,extra:true},
    {...body,payload:{...body.payload,extra:true}},{...body,shiftId:undefined}]) {
    assert.throws(()=>validateEvent(signEvent(invalid)),/Check event/);
  }
});

test("limits batches by actual UTF-8 envelope bytes and count while isolating an oversized record",()=>{
  const events=Array.from({length:215},(_,i)=>validateEvent(signEvent(event(i+1))));
  events.splice(121,0,validateEvent(signEvent(event(301,"ক".repeat(30_000)))));
  events.push(validateEvent(signEvent(event(302,"ক".repeat(23_000)))));
  const {groups,oversized}=batches(events);
  assert.deepEqual(oversized.map(e=>e.sequence),[301]);
  assert.deepEqual(groups.flat(),events.filter(e=>e.sequence!==301));
  assert.equal(groups[0]!.length,MAX_COUNT);
  for(const group of groups) {
    assert.ok(group.length<=MAX_COUNT);
    assert.ok(Buffer.byteLength(JSON.stringify({events:group}))<=MAX_BYTES);
  }
});

test("honors Retry-After seconds, dates and a minimum bounded jitter interval",()=>{
  assert.equal(retryAfter("125"),125000);
  assert.equal(retryAfter("Thu, 01 Jan 1970 00:02:00 GMT",5000),115000);
  assert.equal(retryAfter("invalid"),0);
  assert.ok(retryDelay(2,60_000)>=60_000);
  assert.ok(retryDelay(50)<=600_000);
});

test("cash and store work pause on credentials, respect throttle and keep ambiguous outcomes pending",()=>{
  assert.throws(()=>deliveryFailure(Object.assign(new Error("expired"),{status:403}),1),/expired/);
  assert.equal(deliveryFailure({status:429,retryMs:120000},1).delay,120000);
  assert.equal(deliveryFailure({status:422},0).review,true);
  assert.equal(deliveryFailure(new Error("lost reply"),100).review,false);
  assert.equal(deliveryFailure({status:503},100).review,false);
});

test("rejects unsupported sale fields including approvals and nested unknown keys",()=>{
  const sale={saleDate:new Date().toISOString(),customerId:null,payments:[{method:"cash",amount:10}],
    discount:null,vatPercent:0,idempotencyKey:randomUUID(),items:[{variantId:1,quantity:1,unitPrice:10,discount:null}]};
  const body={...event(1),kind:"sale",payload:{sale,total:10,customerUuid:null}};
  assert.doesNotThrow(()=>validateEvent(signEvent(body)));
  const facts={currency:"BDT",customerUuid:null,subtotal:10,discount:0,vat:0,total:10,due:0,change:0,
    deliveryFee:0,delivery:null,commission:null,lines:[{variant_id:1}],payments:[{method:"cash",amount:10}],
    charges:[],coupons:[],inventory:[]};
  const accepted={version:1,revision:3,browserKey:null,registerId:null,facts,digest:signEvent(facts).digest};
  const withReceipt={...body,payload:{...body.payload,accepted}};
  const saved=validateEvent(signEvent(withReceipt));
  const receipt={eventId:saved.eventId,entityId:saved.entityId,digest:saved.digest,kind:saved.kind,
    remoteId:9,invoiceNumber:"INV-9",reference:saved.reference};
  assert.equal(matches(receipt,saved),false);
  assert.equal(matches({...receipt,factsDigest:accepted.digest},saved),true);
  for(const change of [{change:9},{due:10},{payments:[{method:"card",amount:10}]}]){
    const altered={...facts,...change};
    const evidence={...accepted,facts:altered,digest:"change" in change ? accepted.digest : signEvent(altered).digest};
    assert.throws(()=>validateEvent(signEvent({...body,payload:{...body.payload,accepted:evidence}})),/evidence or tender/);
  }
  for(const change of [{customerId:1},{approvalToken:"private"},{items:[{...sale.items[0],unknown:true}]}]) {
    assert.throws(()=>validateEvent(signEvent({...body,payload:{...body.payload,sale:{...sale,...change}}})));
  }
});
