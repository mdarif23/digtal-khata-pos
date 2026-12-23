import test from "node:test";
import assert from "node:assert/strict";
import { addScanned, scannedUnit, trackedRow } from "../src/platform/cash.ts";

const unit = {id:16,label:"pair",factor:2};
const product = {
  id:141,name:"Tea",sku:"T-1",barcode:"1234",unit:"pc",price:20,
  packs:[unit],tracking:"none",scan:{unitId:16,factor:2,quantity:1,weighted:false},
};

test("a scan selects the exact selling unit and blocks changed pack sizes",()=>{
  const rows=addScanned([],product);
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].unit,unit);
  assert.equal(addScanned(rows,product)[0].quantity,2);
  assert.equal(rows[0].quantity,1);
  assert.throws(()=>addScanned(rows,{...product,packs:[{...unit,factor:3}]}));
  assert.throws(()=>addScanned(rows,{...product,packs:[]}));
  assert.throws(()=>addScanned(rows,{...product,tracking:"serial"}));
});

test("weighed scans retain precision and reject invalid or stale weights",()=>{
  const scan={unitId:null,factor:1,quantity:0.375,weighted:true};
  const tea={...product,soldByWeight:true,scan};
  assert.equal(addScanned(addScanned([],tea),tea)[0].quantity,0.75);
  for(const quantity of [0,-1,0.0009,1.0021,Infinity])
    assert.equal(scannedUnit({...tea,scan:{...scan,quantity}}),null);
  assert.throws(()=>addScanned([],{...tea,soldByWeight:false}));
  assert.throws(()=>addScanned([{...addScanned([],tea)[0],quantity:99999}],tea));
});

test("a scanned pack requires distinct serials or sufficient units of the verified lot",()=>{
  const serial={...product,tracking:"serial"};
  const pack=scannedUnit(serial);
  assert.throws(()=>trackedRow(serial,["ONE","ONE"],undefined,1,pack));
  assert.throws(()=>trackedRow(serial,["ONE"],undefined,1,pack));
  assert.equal(trackedRow(serial,["ONE","TWO"],undefined,1,pack).quantity,1);
  const batch={...product,tracking:"batch"};
  const lot={id:7,batchId:7,batch:"EARLY",batchScan:"de33488e-aa63-431d-bb9d-9dc35a78dd33",available:3};
  assert.throws(()=>trackedRow(batch,[],lot,2,pack));
  assert.equal(trackedRow(batch,[],lot,1,pack).batchScan,lot.batchScan);
});
