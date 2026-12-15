import {test,expect} from "vitest";
import {queueReceipt} from "./receiptQueue";
test("concurrent receipts are serialized, duplicates are skipped, an uncertain dispatch is never repeated",async()=>{
  const events:string[]=[];
  const print=(key:string)=>queueReceipt(key,async()=>{
    events.push(key);
    await Promise.resolve();
    events.push("end");
    if(key==="uncertain")throw Error("uncertain");
    return true;
  });
  const results=await Promise.allSettled(["a","a","uncertain","b","uncertain"].map(print));
  expect(events).toEqual(["a","end","uncertain","end","b","end"]);
  expect(results[1]).toEqual({status:"fulfilled",value:false});
  expect(results[2]?.status).toEqual("rejected");
  expect(results[4]).toEqual({status:"fulfilled",value:false});
});

test("USB short writes require verification and never launch a second print",async()=>{
  const {vi}=await import("vitest");
  const {useHardwareStore}=await import("./deviceManager");
  const {isUsbSupported}=await import("./usb");
  const hardware=useHardwareStore.getState();
  const stub={
    open:vi.fn(),selectConfiguration:vi.fn(),close:vi.fn(async()=>{}),claimInterface:vi.fn(),
    configuration:{interfaces:[{interfaceNumber:1,alternate:{endpoints:[{direction:"out",endpointNumber:1}]}}]},
    transferOut:vi.fn(async()=>({status:"ok",bytesWritten:1}))
  };
  const payload={shopName:"Test",lines:[],subtotal:0,discount:0,vat:0,finalTotal:0};
  try{
    vi.stubGlobal("navigator",{});
    expect(isUsbSupported()).toBe(false);
    hardware.setMode("usb");
    const fallback=vi.fn(async()=>true);
    expect((await hardware.printReceipt(payload,fallback)).mode).toBe("browser");
    vi.stubGlobal("navigator",{usb:{requestDevice:async()=>stub}});
    expect((await hardware.connect()).ok).toBe(true);
    const result=await hardware.printReceipt(payload,fallback);
    expect(result.uncertain).toBe(true);
    expect(stub.transferOut).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(useHardwareStore.getState().connected).toBe(false);
  }finally{
    hardware.disconnect();
    hardware.setMode("browser");
    vi.unstubAllGlobals();
  }
});
