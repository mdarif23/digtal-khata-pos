import assert from "node:assert/strict";
import {test} from "node:test";
import {queueCheck} from "@ezpos/windows-printer";
import {printAdapter} from "../src/adapters/printAdapter.js";
import {parseConfig} from "../src/config/config.js";
import {DrawerKickError} from "../src/types.js";

const name = "RP4xx Series 200DPI TSPL";
const row = {Name:name, Port:"USB002", State:"Normal", Usb:"present"};
const check = queueCheck(name, undefined, true)!;
const state = (changes:Record<string, unknown>) =>
  check.read(JSON.stringify([{...row, ...changes}])).get(name);

test("only label dispatch can query one exact USB TSPL device", () => {
  for (const queue of [undefined, name]) assert.doesNotMatch(queueCheck(queue)!.script,/LabelStatus|WriteFile/);
  assert.equal(check.timeoutMs,8500);
  assert.equal(queueCheck(name)!.timeoutMs,5000);
  assert.equal(queueCheck(undefined, undefined, true),null);
  assert.equal(queueCheck(name,{queue:name,port:"USB002",usbModel:"VID_0FE6&PID_8800"},true),null);
  assert.match(check.script,/VID_0FE6&PID_8800/);
  assert.match(check.script,/0x1b,0x21,0x3f/);
  assert.match(check.script,/jobs.Count -ne 0/);
  assert.doesNotMatch(check.script,/PaperSensor|0x10,0x04,0x04/);
  assert.equal(check.read(JSON.stringify([row,row])).size,0);
  assert.equal(check.read(JSON.stringify([{...row,Name:"Other",Label:0}])).size,0);
  const other=queueCheck("Labels",undefined,true)!;
  const read=(Driver:string)=>other.read(JSON.stringify([{...row,Name:"Labels",Driver}])).get("Labels");
  assert.equal(read(name),"unknown");
  assert.equal(read("Other printer"),"listed");
});

test("Normal and USB present do not prove RP4xx readiness", () => {
  assert.equal(state({Label:0}),"listed");
  for(const Label of [null,undefined,"0","unknown",false,-1,256,0.25]) assert.equal(state({Label}),"unknown");
  assert.equal(state({Label:"offline"}),"offline");
  assert.equal(state({Usb:"absent",Label:0}),"offline");
  assert.equal(state({State:"Busy",Label:0}),"unknown");
  assert.equal(state({Port:"FILE:",Label:0}),"unknown");
  assert.equal(state({Label:2}),"jammed");
  assert.equal(state({Label:4}),"paper_out");
  for(const Label of ["busy",1,8,16,32,64,128]) assert.equal(state({Label}),"attention");
});

test("a failed label never reaches the queue and recovery requires a fresh job",async()=>{
  const config=parseConfig({backendUrl:"https://example.invalid",labelQueue:name,printers:[]});
  const writes:string[]=[];
  const responses=["offline",null,0];
  const run=(id:number)=>printAdapter(config,{
    id,terminalId:2,type:"print_label",status:"received",expiresAt:new Date(Date.now()+20000).toISOString(),
    saleId:null,reason:null,print:{copies:1,bitmap:Buffer.alloc(49*296).toString("base64")},
  },()=>[name],(_q,title)=>{writes.push(title);return true},async(queue,sensor,label)=>{
    assert.equal(queue,name);
    assert.equal(sensor,undefined);
    assert.equal(label,true);
    return check.read(JSON.stringify([{...row,Label:responses.shift()}]));
  })!.kick(Date.now()+20000);
  for(const id of [1,2])await assert.rejects(run(id),e=>e instanceof DrawerKickError && !e.bytesSent &&
    e.queue===(id===1?"offline":"unknown"));
  assert.deepEqual(writes,[]);
  assert.equal((await run(3)).sent,true);
  assert.deepEqual(writes,["ezPos print_label #3"]);
  assert.equal(responses.length,0);
});
