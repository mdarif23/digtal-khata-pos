const {test} = require("node:test");
const assert = require("node:assert/strict");
const {join} = require("node:path");
const {runInNewContext} = require("node:vm");
const {buildSync} = require("esbuild");

const source = buildSync({
  entryPoints:[join(__dirname, "../src/main/paper.ts")], write:false, bundle:true,
  platform:"node", format:"cjs", target:"node24", external:["electron"],
}).outputFiles[0].text;

// No real Electron, process launcher, filesystem, printer or network.
function fixture(names=["Receipt", "Labels"], status="ready", success=true) {
  const seen = {windows:[], probes:[], sensors:[], jobs:[], raw:[], closed:0};
  class BrowserWindow {
    constructor(options) { seen.windows.push(options); }
    async loadURL(url) { seen.html=decodeURIComponent(url.slice(url.indexOf(",")+1)); }
    setContentSize(w,h) { assert.deepEqual([w,h],[576,16]); }
    destroy() { seen.closed++; }
    webContents = {
      setWindowOpenHandler() {},
      async executeJavaScript(code) {
        if (code.includes("style.zoom")) return 16;
        if (code.includes(".decode()")) seen.decoded=true;
        return code.includes("scrollHeight") ? 300 : true;
      },
      async capturePage() {
        const pixels=Buffer.alloc(576*16*4,255);
        if(!status?.blank) for(let j=0;j<48;j++) pixels.fill(0,j*4,j*4+3);
        return {isEmpty:()=>false,getSize:()=>({width:576,height:16}),toBitmap:()=>pixels};
      },
      async getPrintersAsync() { return names.map(name=>({name,displayName:"Alias"})); },
      print(options, done) { seen.jobs.push(options); if(success!==null)done(success); },
    };
  }
  const mocks = new Map([
    ["electron", {BrowserWindow}],
    ["node:path", {join}],
    ["node:fs", {readFileSync:()=>Buffer.from("test font")}],
    ["node:child_process", {execFile(_exe, args, options, done) {
      const {EZPOS_HEALTH_QUEUE:Name, EZPOS_PAPER_PORT:port, EZPOS_PAPER_MODEL:model}=options.env;
      if (options.env.EZPOS_RECEIPT_QUEUE) {
        assert.equal(options.windowsHide,true);
        assert.equal(options.env.EZPOS_RECEIPT_QUEUE,"Receipt");
        return {stdin:{on(){},end(data){
          seen.raw.push(Buffer.from(data,"base64"));
          done(success?null:Error("timeout"),success?"accepted":"");
        }}};
      }
      seen.probes.push(Name);
      const script=Buffer.from(args.at(-1),"base64").toString("utf16le");
      assert.ok(!script.includes(Name));
      assert.equal(script.includes("PaperSensor"), !!port);
      if (port) seen.sensors.push({queue:Name,port,usbModel:model});
      assert.equal(options.windowsHide,true);
      const row={Name,State:status==="paper_out"?"PaperOut":"Normal",Port:"USB001",
        Usb:status==="offline"?"absent":"present",...(typeof status==="object" ? status : {})};
      done(status==="error" ? Error("driver detail") : null, status===""?"":JSON.stringify([row]));
    }}],
  ]);
  const mod = {exports:{}};
  runInNewContext(source, {module:mod, __dirname:"mock", Buffer,
    setTimeout:(fn,ms)=>{assert.equal(ms,30000);return setTimeout(fn,success===null?1:ms);},clearTimeout,
    process:{platform:"win32",env:{SystemRoot:"simulated"}},
    require(name) { assert.ok(mocks.has(name),name); return mocks.get(name); },
  });
  return {...mod.exports, seen};
}
const raster = Buffer.alloc(49*296);
raster[0]=0x80;
raster[49]=0x40;
raster[raster.length-1]=1;
const bitmap=raster.toString("base64");

test("the bound sensor overrides Normal and stays out of label and passive jobs",async()=>{
  const sensor={queue:"Receipt",port:"USB001",usbModel:"VID_1234&PID_5678"};
  for(const snapshot of [{Roll:126},{Roll:114},{Roll:24},{Roll:null},{Roll:18,Port:"USB002"},{Roll:18,State:"Busy"}]){
    const f=fixture(undefined,snapshot);
    await assert.rejects(f.printReceipt("sale",80,"Receipt",sensor),
      [114,126].includes(snapshot.Roll)?/out of paper/:/Check printer/);
    assert.deepEqual(f.seen.sensors,[sensor]);
    assert.equal(f.seen.jobs.length,0);
  }
  const f=fixture(undefined,{Roll:18});
  await assert.rejects(f.printReceipt("sale",80,"Receipt",{...sensor,queue:"Other"}),/Check printer/);
  assert.equal(f.seen.probes.length,0);
  const first=f.printReceipt("sale",80,"Receipt",sensor);
  await assert.rejects(f.printReceipt("copy",80,"Receipt",sensor),/busy/);
  await first;
  await f.printLabel(bitmap,1,"Labels");
  await f.printReceipt("passive",58,"Receipt");
  assert.deepEqual(f.seen.sensors,[sensor]);
  assert.deepEqual(f.seen.jobs.map(job=>job.deviceName),["Receipt","Labels","Receipt"]);
});

test("a missing print callback times out without replaying the job", async()=>{
  const f=fixture(undefined,"ready",null);
  await assert.rejects(f.printReceipt("sale",80,"Receipt"),/outcome unknown/);
  assert.equal(f.seen.jobs.length,1);
  assert.equal(f.seen.closed,1);
});

test("50 × 38 mm labels use one fixed page with the original MSB-first black pixels", async()=>{
  const {printLabel,seen}=fixture();
  await printLabel(bitmap,50,"Labels");
  assert.deepEqual(seen.probes,["Labels"]);
  assert.equal(seen.jobs.length,1);
  const job=seen.jobs[0];
  assert.equal(job.deviceName,"Labels");
  assert.equal(job.silent,true);
  assert.equal(job.pageSize.width,50000);
  assert.equal(job.pageSize.height,38000);
  assert.equal(job.copies,50);
  assert.equal(job.pageRanges[0].from,0);
  assert.equal(job.pageRanges[0].to,0);
  assert.equal(seen.windows[0].webPreferences.nodeIntegration,false);
  assert.equal(seen.windows[0].webPreferences.sandbox,true);
  assert.equal(seen.windows[0].webPreferences.contextIsolation,true);
  assert.equal(seen.closed,1);
  assert.equal(seen.decoded,true);
  assert.match(seen.html,/size:50mm 38mm/);
  assert.match(seen.html,/left:0.5mm;top:0.5mm;width:49mm;height:37mm/);
  assert.doesNotMatch(seen.html,/<script|https?:/i);
  const bmp=Buffer.from(seen.html.match(/data:image\/bmp;base64,([^"]+)/)[1],"base64");
  assert.equal(bmp.readInt32LE(18),392);
  assert.equal(bmp.readInt32LE(22),-296);
  assert.equal(bmp.readUInt16LE(28),1);
  assert.deepEqual([...bmp.subarray(54,62)],[255,255,255,0,0,0,0,0]);
  const start=bmp.readUInt32LE(10);
  for(let y=0;y<296;y++) assert.deepEqual(bmp.subarray(start+y*52,start+y*52+49),raster.subarray(y*49,(y+1)*49));
});

test("RP4xx labels require a fresh zero status byte and never reuse a past success",async()=>{
  const name="RP4xx Series 200DPI TSPL";
  const status={Label:0};
  const f=fixture([name],status);
  await f.printLabel(bitmap,1,name);
  for (const [value,warning] of [["offline",/offline/],[null,/unavailable/],["busy",/attention/],[4,/out of paper/]]) {
    status.Label=value;
    await assert.rejects(f.printLabel(bitmap,1,name),warning);
    assert.equal(f.seen.jobs.length,1);
  }
  status.Label=0;
  await f.printLabel(bitmap,1,name);
  assert.equal(f.seen.jobs.length,2);
  assert.equal(f.seen.probes.length,6);
});

test("invalid raster or copy count fails before creating any window", async()=>{
  const {printLabel,seen}=fixture();
  for (const data of [null,"<script>",bitmap+" ",bitmap.slice(0,-2)+"B=",Buffer.alloc(raster.length+1).toString("base64")])
    await assert.rejects(printLabel(data,1,"Labels"),/Invalid label/);
  for (const count of ["2",0,1.5,51,NaN]) await assert.rejects(printLabel(bitmap,count,"Labels"),/Invalid label/);
  assert.equal(seen.windows.length,0);
});

test("receipts and labels require a unique exact queue and a successful preflight", async()=>{
  for (const role of ["receipt","label"]) {
    const submit=(f,name)=>role==="receipt" ? f.printReceipt("receipt",80,name) : f.printLabel(bitmap,1,name);
    for (const name of ["","   ","Alias","LABELS","Receipt","Receipt (Copy 1)"]) {
      const f=fixture(["Labels","Receipt","receipt"]);
      await assert.rejects(submit(f,name),new RegExp("selected "+role+" printer"));
      assert.equal(f.seen.jobs.length,0);
      assert.equal(f.seen.probes.length,0);
    }
    for (const state of ["paper_out","error","offline",""]) {
      const f=fixture(["Office's [counter]"],state);
      await assert.rejects(submit(f,"Office's [counter]"),state==="paper_out" ? /out of paper/ :
        role==="receipt" ? /Check printer and paper/ : state==="offline" ? /Label printer offline/ : /Label printer unavailable/);
      assert.equal(f.seen.jobs.length,0);
      assert.equal(f.seen.closed,1);
    }
    const failed=fixture(["Counter #5"],"ready",false);
    await assert.rejects(submit(failed,"Counter #5"),/outcome unknown/);
    assert.equal(failed.seen.jobs.length,1);
    assert.equal(failed.seen.closed,1);
  }
});

test("mixed tender receipts show Paid and preserve the chosen paper width",async()=>{
  const {paper,printReceipt,seen}=fixture();
  const html=paper({items:[],paidAmount:20,change:0,finalTotal:20,invoiceNumber:"<script>"},58,true);
  assert.match(html,/Paid <b>20\.00/);
  assert.doesNotMatch(html,/<script>|Cash <b>/);
  await printReceipt(html,58,"Receipt");
  assert.deepEqual(seen.probes,["Receipt"]);
  assert.equal(seen.jobs[0].deviceName,"Receipt");
  assert.equal(seen.jobs[0].pageSize.width,58000);
  assert.ok(seen.jobs[0].pageSize.height>=60000);
});

const thermal={queue:"Receipt",port:"USB001",usbModel:"VID_0FE6&PID_811E"};
test("bound 80 mm thermal receipt uses one framed raster and cut, never the driver",async()=>{
  const f=fixture(undefined,{Roll:18});
  await f.printReceipt("copy",80,"Receipt",thermal);
  assert.equal(f.seen.jobs.length,0);
  assert.deepEqual(f.seen.sensors,[thermal]);
  assert.equal(f.seen.raw.length,1);
  const job=f.seen.raw[0];
  assert.deepEqual([...job.subarray(0,10)],[27,64,29,118,48,0,72,0,16,0]);
  assert.equal(job.length,10+16*72+7);
  assert.deepEqual(job.subarray(10,16),Buffer.alloc(6,255));
  assert.deepEqual(job.subarray(16,-7),Buffer.alloc(16*72-6));
  assert.deepEqual([...job.subarray(-7)],[10,10,10,10,29,86,0]);
  assert.equal(f.seen.closed,1);
});
test("blank image and missing paper block thermal output before dispatch",async()=>{
  for(const state of [{Roll:18,blank:true},{Roll:126},{Roll:18,Port:"USB002"}]){
    const f=fixture(undefined,state);
    await assert.rejects(f.printReceipt("sale",80,"Receipt",thermal),/Check printer|out of paper/);
    assert.equal(f.seen.raw.length+f.seen.jobs.length,0);
    assert.equal(f.seen.closed,1);
  }
});
test("uncertain thermal writes do not fall back to driver printing or replay",async()=>{
  const f=fixture(undefined,{Roll:18},false);
  await assert.rejects(f.printReceipt("sale",80,"Receipt",thermal),/outcome unknown/);
  assert.equal(f.seen.raw.length,1);
  assert.equal(f.seen.jobs.length,0);
  assert.equal(f.seen.closed,1);
});
