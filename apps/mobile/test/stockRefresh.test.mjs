import test from "node:test";
import assert from "node:assert/strict";
import {idleCatalog,stockShortage} from "../src/platform/stockRefresh.ts";

test("accepts a shortage only for a well-formed stock rejection",()=>{
  const details={variantId:4,available:0};
  const code="POS_STOCK_SHORTAGE";
  assert.deepEqual(stockShortage({code,details}),details);
  assert.deepEqual(stockShortage({message:"Insufficient stock for variant 4. Available: 0"}),details);
  assert.equal(stockShortage({code:"other",details}),undefined);
  assert.equal(stockShortage({code,details:{...details,available:null}}),undefined);
  assert.equal(stockShortage({code,details:{...details,variantId:-1}}),undefined);
});
test("idle refresh leaves new search text, scanned units and extended pages alone",()=>{
  const view={q:"tea",scan:false,paged:false};
  assert.ok(idleCatalog(view,"tea"));
  assert.ok(!idleCatalog(view,"cup"));
  assert.ok(!idleCatalog({...view,scan:true},"tea"));
  assert.ok(!idleCatalog({...view,paged:true},"tea"));
});
