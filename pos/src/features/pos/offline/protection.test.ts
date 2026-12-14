// @vitest-environment node
import {expect,it} from "vitest";
import {protect,unlock,queueCopy,compareQueue} from "./protection";
import type {OutboxEntry} from "./db";
const scope="outbox:1:2:l3:t4",destination="https://store.test/api";
const row={scope,destination,clientSaleId:"unique-original",status:"pending",payload:{amount:12}} as OutboxEntry;
it("authenticates protected files and prevents swapping resume data with receipts",async()=>{
 const key="synthetic-very-long-test-key";
 const bytes=await protect(row,key,"queue");
 expect(new TextDecoder().decode(bytes)).not.toContain("unique-original");
 expect(await unlock(bytes,key,"queue")).toEqual(row);
 await expect(unlock(bytes,key,"resume")).rejects.toThrow();
 await expect(unlock(bytes,key+"x","queue")).rejects.toThrow();
 bytes[39]=bytes[39]!^1;
 await expect(unlock(bytes,key,"queue")).rejects.toThrow();
});
it("never merges duplicates, unknown scopes or another destination",()=>{
 const data=queueCopy([row],scope,destination);
 expect(compareQueue(data,[row],scope,destination).matched).toBe(1);
 expect(compareQueue(data,[],scope,destination).missing).toEqual([row.clientSaleId]);
 expect(compareQueue(data,[{...row,payload:{amount:13}}],scope,destination).conflicts).toEqual([row.clientSaleId]);
 expect(()=>queueCopy([row,row],scope,destination)).toThrow();
 expect(()=>compareQueue(data,[],scope+"1",destination)).toThrow();
 expect(()=>compareQueue(data,[],scope,destination+"x")).toThrow();
});
