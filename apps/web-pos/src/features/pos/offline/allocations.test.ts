import { expect, it, vi } from "vitest";
import { debitGrants } from "./allocations.js";
vi.mock("../../../api/axios.js",()=>({default:{}}));

const grant={variantId:7,policy:"allocated" as const,remainingQty:1.125,allocatedQty:1.125,consumedQty:0,
  expiresAt:"2026-12-14T06:00:00Z"};
const now=Date.parse(grant.expiresAt)-1;
const cart=[{variantId:7,baseQty:1},{variantId:7,baseQty:0.125}];
it("requires an explicit store hold and checks expiry after combining base units",()=>{
  expect(()=>debitGrants([grant],cart,now,true)).toThrow(/reserve/);
  const held={...grant,storeHeld:true};
  const used=debitGrants([held],cart,now,true);
  expect(used[0]?.remainingQty).toBe(0);
  expect(()=>debitGrants(used,cart,now,true)).toThrow(/exceeded/);
  expect(()=>debitGrants([held],cart,now+1,true)).toThrow(/Reconnect/);
  expect(held.remainingQty).toBe(1.125);
});
it("leaves a cloud allowance usable and rejects a cart with a missing item",()=>{
  expect(debitGrants([grant],cart,now)[0]?.consumedQty).toBe(1.125);
  expect(()=>debitGrants([grant],[...cart,{variantId:9,baseQty:1}],now)).toThrow(/Reconnect/);
});
