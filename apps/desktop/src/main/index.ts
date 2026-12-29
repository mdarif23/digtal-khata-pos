import {app,clipboard,BrowserWindow,dialog,ipcMain,Menu,protocol,screen,session,shell,type MenuItemConstructorOptions} from "electron";
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {extname,join,resolve,sep} from "node:path";
import {z} from "zod";
import {availableParallelism} from "node:os";
import {documentHtml,labCatalog,updateJournalClear} from "@ezpos/pos-core";
import {WindowsNotice} from "./updateNotice";
import {Journal} from "./journal";
import {Register,receiptPaperSensor} from "./register";
import {paper,printLabel,printReceipt,showPaper} from "./paper";

const setup="ezpos://setup/",pos="ezpos://register/";
let updates:WindowsNotice|undefined;
let customerOrigin:string|undefined;
let customerSite:string|undefined;
if (process.platform === "win32" && app.isPackaged) {
  const metadata = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"));
  if (metadata.name === "ezpos-windows" || metadata.name === "ezpos-windows-preview") {
    if (typeof metadata.ezposApiOrigin !== "string") throw Error("Missing customer service address.");
    customerOrigin = metadata.ezposApiOrigin;
    if (metadata.name === "ezpos-windows") {
      const site = new URL(metadata.ezposSiteOrigin);
      if (site.protocol !== "https:" || site.origin !== metadata.ezposSiteOrigin) throw Error("Invalid website address.");
      customerSite = site.origin;
    }
  }
  if (metadata.ezposAppId) app.setAppUserModelId(metadata.ezposAppId);
  const offer=labCatalog.find(row=>row.platform==="windows-x64");
  if (offer && process.arch==="x64" && metadata.name==="ezpos-desktop-d01-lab")
    updates=new WindowsNotice(offer,metadata.ezposAppId,app.getVersion(),availableParallelism());
}
let win:BrowserWindow, display:BrowserWindow|undefined, register:Register, db:Journal;
const startup = new AbortController();
let landing=process.argv.includes("ezpos-pilot://shift")? "register":"";
protocol.registerSchemesAsPrivileged([{scheme:"ezpos",privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance",(_,argv)=>{
    if (!win || win.isDestroyed() || startup.signal.aborted) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    if (!register.locked && !db.pending(register.scope)) {
      if (argv.includes("ezpos-pilot://shift")) void win.loadURL(pos+"register");
      if (argv.includes("ezpos-pilot://checkout")) void win.loadURL(pos);
    }
  });
  app.whenReady().then(start).catch(()=>{
    if (startup.signal.aborted) return;
    dialog.showErrorBox("ezPos recovery","Cannot open the protected register. Keep the existing profile and contact support. No database was reset.");
    app.quit();
  });
}
app.on("window-all-closed",()=>app.quit());
app.on("will-quit",()=>{ startup.abort(); db?.close(); });

const types:Record<string,string>={".html":"text/html",".js":"text/javascript",".css":"text/css",".svg":"image/svg+xml",
  ".png":"image/png",".woff2":"font/woff2",".webmanifest":"application/manifest+json",".json":"application/json"};
function asset(url:URL) {
  if (!["register","setup"].includes(url.host)) return new Response(null,{status:404});
  const root=join(__dirname,url.host==="setup"?"shell":"ui");
  const name=url.pathname==="/"||!extname(url.pathname)?"index.html":url.pathname.slice(1);
  const target=resolve(root,name);
  const mime=types[extname(target)];
  if (!mime || !target.startsWith(root+sep) || !existsSync(target)) return new Response(null,{status:404});
  return new Response(new Uint8Array(readFileSync(target)),{headers:{"Content-Type":mime+"; charset=utf-8",
    "Content-Security-Policy":"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options":"nosniff"}});
}
function trusted(event:Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,origin:string) {
  return event.sender===win.webContents && event.senderFrame===win.webContents.mainFrame &&
    event.senderFrame.url.startsWith(origin);
}
// Expose only known output states. Never forward an OS, profile or API error to the renderer.
class OutputError extends Error {}
async function output(run:()=>Promise<void>) {
  try { await run(); }
  catch (error) {
    switch (error instanceof Error ? error.message : "") {
      case "Printer is out of paper.": throw new OutputError("PAPER_OUT");
      case "Label printer offline.": throw new OutputError("LABEL_OFFLINE");
      case "Label printer needs attention.": throw new OutputError("LABEL_ATTENTION");
      case "Label printer unavailable.": throw new OutputError("LABEL_UNVERIFIED");
      case "Receipt output busy.": throw new OutputError("BUSY");
      case "Check the selected receipt printer.":
      case "Check the selected label printer.":
      case "Check printer and paper.":
      case "Invalid label bitmap or copies.": throw new OutputError("UNAVAILABLE");
      default: throw new OutputError("UNCERTAIN");
    }
  }
}
function handle(name:string,origin:string,run:(...args:any[])=>unknown) {
  ipcMain.handle(name, async(e,...args)=>{
    if (!trusted(e,origin)) throw Error("Untrusted frame.");
    try {return await run(...args);}
    catch (error) {
      if (error instanceof OutputError) throw error;
      throw Error("Check the register, permissions and connection. Keep pending receipts.");
    }
  });
}
function inform(message:string) {void dialog.showMessageBox(win,{type:"warning",message});}
async function lock() {
  updates?.invalidate();
  await register.lock();
  display?.destroy();
  menus();
  await win.loadURL(setup);
}
async function print(id:number,copy:boolean) {
  const r=db.saved(register.scope,z.number().int().positive().parse(id));
  const {width,printer,receiptPaperSensor:sensor}=register.info();
  const html=paper(r,width,z.boolean().parse(copy));
  await output(()=>printReceipt(html,width,printer,sensor));
}
let lastNotice:string|null=null;
function noticeLabel() {
  return updates?.label(register.idleForReview,()=>updateJournalClear(db.offlineStorage(),"windows-x64")) ?? null;
}
function refreshNotice() {
  if (updates && !startup.signal.aborted && noticeLabel()!==lastNotice) menus();
}
function menus() {
  const items:MenuItemConstructorOptions[]=[];
  if (!register.locked) {
    items.push({label:"Checkout",accelerator:"Ctrl+1",click:()=>void win.loadURL(pos)},
      {label:"Cash register",accelerator:"Ctrl+2",click:()=>void win.loadURL(pos+"register")},
      {label:"Customer receipt display",click:()=>{
        const other=screen.getAllDisplays().find(d=>d.id!==screen.getDisplayMatching(win.getBounds()).id);
        if (!other) return inform("Connect a second display first.");
        if (display) return display.focus();
        display=new BrowserWindow({...other.bounds,fullscreen:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
        display.removeMenu();
        display.on("closed",()=>{display=undefined;});
        void display.loadURL("data:text/html,<h1 style='text-align:center'>ezPos</h1>");
      }},
      {label:"Reprint a saved receipt",submenu:db.latest(register.scope).map(row=>({
        label:String(db.saved(register.scope,Number(row.sale)).invoiceNumber).replaceAll("&","&&"),
        click:()=>void print(Number(row.sale),true).catch(error=>inform(
          error.message==="PAPER_OUT" ? "Load paper, then check the queue before making a copy." :
          "Check the printer, queue and last receipt before making another copy. The sale is saved."))}))},
      {label:"Sign out",click:()=>void lock().catch(()=>inform("Wait for checkout to finish."))});
  }
  if (customerSite) {
    const site = customerSite;
    if (register.locked) items.push({label:"Create a shop", click:()=>void shell.openExternal(site+"/sign-up")
      .catch(()=>inform("Open "+site+"/sign-up in your browser."))});
    items.push({label:"Check for updates · v"+app.getVersion(),click:()=>{
      if (!updateJournalClear(db.offlineStorage(),"windows-x64"))
        return inform("Finish checkout, sync pending payments and return unused reservations before updating.");
      void shell.openExternal(site+"/download").catch(()=>inform("Open "+site+"/download in your browser."));
    }});
  }
  items.push({label:"Export support summary",click:()=>void support()},{role:"quit"});
  const menu:MenuItemConstructorOptions[]=[{label:"Register",submenu:items},{role:"editMenu"},{role:"windowMenu"}];
  lastNotice=noticeLabel();
  if (lastNotice) menu.push({label:lastNotice,submenu:[
    {label:"Review status",click:()=>{
      const status=noticeLabel();
      refreshNotice();
      if (status) void dialog.showMessageBox(win,{type:"info",message:status,
        detail:"Lab only. Finish checkout and sync every cashier before review. Installation and public downloads are disabled."});
    }},
    {label:"Remind me in one hour",click:()=>{updates?.later();refreshNotice();}},
  ]});
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}
async function support() {
  const choice=await dialog.showSaveDialog(win,{defaultPath:"ezpos-support.json",filters:[{name:"JSON",extensions:["json"]}]});
  if (!choice.canceled && choice.filePath) writeFileSync(choice.filePath,JSON.stringify({
    version:app.getVersion(),os:process.platform,architecture:process.arch,storage:"SQLite",...db.summary(),setup:db.setupSummary(),
    screens:screen.getAllDisplays().length, printerConfigured:!!register.info().printer,
    labelPrinterConfigured:!!register.info().labelPrinter},null,2));
}
async function start() {
  const folder=app.getPath("userData");
  db=Journal.openProfile(folder);
  register=new Register(folder,db,startup.signal,customerOrigin);
  let preparingProfile = true;
  void register.ready.then(() => { preparingProfile = false; });
  session.defaultSession.setPermissionRequestHandler((_wc,_permission,done)=>done(false));
  session.defaultSession.setPermissionCheckHandler(()=>false);
  session.defaultSession.on("will-download",event=>event.preventDefault());
  protocol.handle("ezpos",async req=>{
    try {
      const url=new URL(req.url);
      if (url.host==="register" && url.pathname.startsWith("/api/")) {
        const sessionCheck=req.method==="GET" && url.pathname==="/api/sessions/current";
        const generation=updates && (sessionCheck || req.method==="POST") ? updates.invalidate() : undefined;
        const res=await register.api(req,url);
        if (updates && sessionCheck && generation!==undefined)
          void updates.observe(generation,res).then(refreshNotice);
        if (url.pathname==="/api/sales" && res.status===201) {
          menus();
          if (display) {
            const last=db.latest(register.scope)[0];
            if (last) void showPaper(display,paper(db.saved(register.scope,Number(last.sale)),80,false,true)).catch(()=>{});
          }
        }
        return res;
      }
      return asset(url);
    } catch { return Response.json({message:"Reconnect to the original register. Check the original receipt before retrying."},{status:503}); }
  });
  win=new BrowserWindow({show:false,width:1380,height:900,minWidth:980,minHeight:680,backgroundColor:"#f6f8f7",
    webPreferences:{preload:join(__dirname,"preload.cjs"),backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false,
      webSecurity:true,devTools:!app.isPackaged,partition:""}});
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",(event,url)=>{
    if (!url.startsWith(pos) || register.locked) event.preventDefault();
  });
  // Cancel first-run polling at the close request, before renderer teardown.
  // A paired register retains its normal close and payment recovery behavior.
  win.on("close",()=>{ if (preparingProfile) startup.abort(); });
  win.on("closed",()=>{ startup.abort(); display?.destroy(); });
  if (updates) {
    const poll=setInterval(refreshNotice,15000);
    startup.signal.addEventListener("abort",()=>clearInterval(poll),{once:true});
    win.on("focus",refreshNotice);
  }
  ipcMain.on("tracking",e=>{e.returnValue=trusted(e,pos)&&register.tracking;});
  ipcMain.on("customerLookup",e=>{e.returnValue=trusted(e,pos)&&register.customerLookup;});
  ipcMain.on("offlineEnabled",e=>{e.returnValue=trusted(e,pos)&&register.offlineEnabled;});
  handle("offlineCash",pos,cmd=>register.offline(cmd));
  ipcMain.on("advanced",e=>{e.returnValue=trusted(e,pos)&&register.advanced;});
  ipcMain.on("delivery",e=>{e.returnValue=trusted(e,pos)&&register.delivery;});
  ipcMain.on("pricing",e=>{e.returnValue=trusted(e,pos)&&register.pricing;});
  ipcMain.on("baskets",e=>{e.returnValue=trusted(e,pos)&&register.baskets;});
  ipcMain.on("deskTools",e=>{e.returnValue=trusted(e,pos)&&register.deskTools;});
  ipcMain.on("officeTools",e=>{e.returnValue=trusted(e,pos)&&register.officeTools;});
  ipcMain.on("stockTools",e=>{e.returnValue=trusted(e,pos)&&register.stockTools;});
  ipcMain.on("tradeTools",e=>{e.returnValue=trusted(e,pos)&&register.tradeTools;});
  ipcMain.on("cashTools",e=>{e.returnValue=trusted(e,pos)&&register.cashTools;});
  ipcMain.on("counter",e=>{e.returnValue=trusted(e,pos)?register.counter??null:null;});
  ipcMain.on("terminal",e=>{e.returnValue=trusted(e,pos)?register.terminal:null;});
  ipcMain.on("canPrintLabels",e=>{e.returnValue=trusted(e,pos)&&register.canPrintLabels;});
  ipcMain.on("autoDrawer",e=>{e.returnValue=trusted(e,pos)&&register.autoDrawer;});
  handle("info",setup,async()=>{
    const ready = await register.ready;
    if (startup.signal.aborted) return;
    if (!ready) throw Error("Check protected storage.");
    return {...register.info(),...db.setupSummary(),version:app.getVersion(),
      printers:(await win.webContents.getPrintersAsync().catch(()=>[])).map(p=>p.name)};
  });
  handle("support",setup,support);
  handle("printer",setup,async(name,width,label,rawSensor,rawDrawer)=>{
    const queue=z.string().max(512);
    const receipt=queue.min(1).parse(name);
    const labelPrinter=queue.optional().parse(label) ?? register.info().labelPrinter;
    const sensor=receiptPaperSensor.nullish().parse(rawSensor);
    const autoDrawer=z.boolean().optional().parse(rawDrawer);
    if (sensor && sensor.queue!==receipt) throw Error("Check the receipt printer.");
    const available=new Set((await win.webContents.getPrintersAsync()).map(p=>p.name));
    if (!available.has(receipt) || (labelPrinter && !available.has(labelPrinter))) throw Error("Unknown printer.");
    await register.setPrinter(receipt,z.union([z.literal(58),z.literal(80)]).parse(width),labelPrinter,sensor,autoDrawer);
  });
  const enter=async(raw?:unknown)=>{
    updates?.invalidate();
    await register.unlock(raw);
    menus();
    const page=db.pending(register.scope)?"":landing;
    landing="";
    await win.loadURL(pos+page);
  };
  handle("login",setup,enter);
  handle("resume",setup,()=>enter());
  handle("lock",pos,lock);
  handle("draft",pos,()=>db.readDraft(register.scope));
  handle("recovery",pos,()=>db.recovery(register.scope));
  const saveCart=(cart:unknown,key:unknown)=>db.saveDraft(register.scope,
    z.array(z.unknown()).max(1000).parse(cart),z.string().max(128).nullable().parse(key));
  handle("saveCart",pos,saveCart);
  // A completed edit must already be on disk if Windows kills the renderer.
  // Restrict this synchronous bridge to local SQLite, never a network call.
  ipcMain.on("checkpointCart",(event,cart,key)=>{
    try {
      if (!trusted(event,pos)) throw Error();
      saveCart(cart,key);
      event.returnValue=true;
    } catch { event.returnValue=false; }
  });
  handle("pending",pos,()=>db.pending(register.scope));
  handle("freeze",pos,(order,cart)=>register.freeze(order,z.array(z.unknown()).max(1000).parse(cart)));
  handle("finish",pos,(id,applied)=>{
    // Only a validated server response can change the operation state.
    db.verifyFinish(register.scope,z.string().min(8).max(128).parse(id),z.boolean().parse(applied));
  });
  handle("print",pos,print);
  let labelBusy=false;
  handle("printLabel",pos,async(bitmap:unknown)=>{
    if (labelBusy) throw new OutputError("BUSY");
    if (!register.canPrintLabels || typeof bitmap!=="string" || bitmap.length>20000)
      throw new OutputError("UNAVAILABLE");
    labelBusy=true;
    try {
      const printer=await register.authorizedLabelPrinter().catch(()=>{throw new OutputError("UNAVAILABLE");});
      await output(()=>printLabel(bitmap,1,printer));
    } finally {labelBusy=false;}
  });
  handle("counterDocument",pos,async(mode:unknown,body:unknown)=>{
    if(register.locked || !register.baskets) throw Error("Register unavailable.");
    const text=z.string().min(1).max(256000).parse(body);
    if(mode==="copy") return clipboard.writeText(text);
    if(mode!=="print") throw Error("Invalid output.");
    const {width,printer,receiptPaperSensor:sensor}=register.info();
    const html=documentHtml(text).replace("</style>",`body{margin:0;padding:3mm;box-sizing:border-box;width:${width}mm;font-size:${width===58?11:13}px}</style>`);
    await output(()=>printReceipt(html,width,printer,sensor));
  });
  menus();
  await win.loadURL(setup);
  if (!startup.signal.aborted) win.show();
}
