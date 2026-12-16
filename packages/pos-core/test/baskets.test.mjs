import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesHold, quoteActions, mayConvert } from "../dist/index.js";

test("conversion needs a convertible quote, permission, empty basket and assigned shift", () => {
  const menu={convert:true,shiftId:8};
  const quote={status:"sent",total:10};
  for (const status of ["accepted","sent"]) assert.ok(mayConvert(menu,{...quote,status},true));
  for (const status of ["draft","expired","converted","converting","cancelled","rejected"])
    assert.equal(mayConvert(menu,{...quote,status},true),false);
  assert.equal(mayConvert(menu,quote,false),false);
  assert.equal(mayConvert({...menu,shiftId:null},quote,true),false);
  assert.equal(mayConvert({...menu,convert:false},quote,true),false);
  assert.equal(mayConvert(menu,{...quote,saleId:12},true),false);
});

test("a delayed hold confirmation cannot clear a changed basket", () => {
  const saved = [{ variantId: 12, quantity: 2 }, { variantId: 9, quantity: 1 }];
  assert.ok(matchesHold(saved.map(row => ({ ...row })), saved));
  assert.equal(matchesHold([], saved), false);
  assert.equal(matchesHold([...saved].reverse(), saved), false);
  assert.equal(matchesHold([{ variantId: 12, quantity: 3 }, saved[1]], saved), false);
  assert.equal(matchesHold([saved[0], { variantId: 10, quantity: 1 }], saved), false);
});

test("installed quotation status controls cannot convert or reopen a closed document", () => {
  assert.deepEqual(quoteActions("draft"), ["sent", "accepted", "rejected", "cancelled"]);
  assert.deepEqual(quoteActions("sent"), ["accepted", "rejected", "cancelled"]);
  assert.deepEqual(quoteActions("accepted"), ["cancelled"]);
  for (const status of ["cancelled", "converted", "converting", "rejected", "expired", "unknown"])
    assert.deepEqual(quoteActions(status), []);
});
