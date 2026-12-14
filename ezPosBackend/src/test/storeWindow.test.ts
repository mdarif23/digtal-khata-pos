import {strict as assert} from "node:assert";
import {test} from "node:test";
import {VerificationWindow,allocationDeadline,checkCloudTime} from "../store/verificationWindow.js";
import {computeSubscriptionState} from "../utils/subscription.js";

const midnight=Date.parse("2026-12-16T00:00:00+06:00");
const hour=3600000;
test("store clock • preserves authority for a short disconnect, ends at exactly 24 hours or credential expiry",()=>{
  const w=new VerificationWindow();
  assert.equal(w.active(midnight,0),false);
  w.reset(midnight,midnight+48*hour,midnight,0);
  assert.ok(w.active(midnight+24*hour-1,24*hour-1));
  assert.equal(w.active(midnight+24*hour,24*hour),false);
  w.reset(midnight,midnight+hour,midnight,0);
  assert.equal(w.active(midnight+hour-1000,hour),false);
});
test("store clock • rollback and forward jumps require fresh verification even if the wall clock returns",()=>{
  for(const offset of [-hour,hour]){
    const w=new VerificationWindow();
    w.reset(midnight,midnight+48*hour,midnight,0);
    assert.equal(w.active(midnight+offset,50),false);
    assert.equal(w.active(midnight+51,51),false);
    w.reset(midnight,midnight+48*hour,midnight,55);
    assert.ok(w.active(midnight+100,155));
  }
});
test("store clock • rejects a future verification at restart and checks the authenticated cloud timestamp",()=>{
  const w=new VerificationWindow();
  w.reset(midnight+hour,midnight+48*hour,midnight,0);
  assert.equal(w.active(midnight,0),false);
  for(const invalid of [midnight+120001,midnight-120001,NaN,null,"bad"])assert.throws(()=>checkCloudTime(invalid,midnight));
  checkCloudTime(midnight+120000,midnight);
  checkCloudTime(undefined,midnight);
});
test("store clock • allocations respect business midnight, eight hours and the end of a renewal",()=>{
  assert.equal(allocationDeadline(midnight-1,midnight),midnight);
  assert.equal(allocationDeadline(midnight,midnight+24*hour),midnight+8*hour);
  assert.equal(allocationDeadline(midnight,midnight+24*hour,midnight+1),midnight+1);
});
test("store clock • expired trial or absent subscription cannot renew",()=>{
  const trial={status:"trialing" as const,currentPeriodEnd:new Date(midnight)};
  assert.equal(computeSubscriptionState(trial,new Date(midnight-1)).accessMode,"full");
  assert.equal(computeSubscriptionState(trial,new Date(midnight+1)).accessMode,"read_only");
  assert.equal(computeSubscriptionState(null).accessMode,"read_only");
});
