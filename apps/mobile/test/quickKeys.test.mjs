import {test} from "node:test";
import assert from "node:assert/strict";
import {changeQuickKeys} from "../src/platform/quickKeys.ts";

const pin=(keys,id,name="পণ্য")=>changeQuickKeys(keys,{action:"pin",id,name});

test("speed keys preserve the persisted layout when reordering and removing",()=>{
  const initial=pin(pin([],1),2,"Rice");
  const next=changeQuickKeys(initial,{action:"first",index:1});
  assert.deepEqual(next.map(i=>[i.variantId,i.sortOrder]),[[2,0],[1,1]]);
  assert.deepEqual(changeQuickKeys(next,{action:"remove",index:0}),pin([],1));
  assert.deepEqual(initial.map(i=>[i.label,i.sortOrder]),[["পণ্য",0],["Rice",1]]);
});
test("speed keys refuse duplicate variants, bad indices and overlong layouts",()=>{
  let keys=pin([],1);
  for(const id of [0,1,-2,NaN,1.1]) assert.equal(pin(keys,id),keys);
  assert.equal(pin(keys,2,"  "),keys);
  assert.equal(changeQuickKeys(keys,{action:"remove",index:-1}),keys);
  assert.equal(changeQuickKeys(keys,{action:"first",index:1}),keys);
  for(let id=2;id<=60;id++) keys=pin(keys,id);
  assert.equal(keys.length,60);
  assert.equal(pin(keys,61),keys);
});
test("quick key labels fit the server limit without splitting a Unicode character",()=>{
  const name="a".repeat(39);
  assert.equal(pin([],2,name+"🌾")[0].label,name);
});
