import { test } from "node:test";
import assert from "node:assert/strict";
import { completeBundle } from "../src/platform/cash.ts";

const offer = {name:"Tea break",components:[
  {variantId:1,quantity:8,unit:"pc",productName:"Tea"},
  {variantId:2,quantity:2,unit:"pc",productName:"Bun"},
]};
const pack = {variantId:1,quantity:1,unit:{id:3,label:"Box",factor:6}};
const bun = {variantId:2,quantity:1,unit:{id:null,label:"pc",factor:1},discount:{type:"percentage",value:10}};

test("a bundle fills only missing base units, retains discounts and ignores duplicate taps", () => {
  const rows=completeBundle([pack,bun],offer);
  assert.deepEqual(rows.map(r=>r.quantity),[1,2,2]);
  assert.deepEqual(rows[1].discount,bun.discount);
  assert.equal(rows[2].variantId,1);
  assert.equal(rows[2].unit.id,null);
  assert.equal(completeBundle(rows,offer),rows);
  assert.equal(bun.quantity,1);
});

test("partial weights complete a bundle once without losing line adjustments", () => {
  const tea={...bun,variantId:1,quantity:0.375,soldByWeight:true,priceOverride:{unitPrice:9,reason:"Lab"}};
  const rows=completeBundle([pack,tea,bun],offer);
  assert.deepEqual(rows[1],{...tea,quantity:2});
  assert.equal(tea.quantity,0.375);
  assert.deepEqual(completeBundle(rows,offer),rows);
  assert.throws(()=>completeBundle([{...tea,soldByWeight:false},bun],offer),/units/);
});

test("a later tracked component or full basket leaves no partial bundle", () => {
  const rows=[pack,{...bun,batchId:1}];
  assert.throws(()=>completeBundle(rows,offer),/units/);
  assert.deepEqual(rows.map(r=>r.quantity),[1,1]);
  const full=Array.from({length:99},(_,i)=>({...pack,variantId:i+3}));
  assert.throws(()=>completeBundle(full,offer),/limits/);
  assert.equal(full.length,99);
});
