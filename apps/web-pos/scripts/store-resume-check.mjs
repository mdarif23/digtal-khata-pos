// Isolated browser and synthetic API. No external address or local installation is used.
import {chromium} from "playwright";
import {build} from "esbuild";
import {readFile,readdir} from "node:fs/promises";
import {createServer} from "node:http";
import {once} from "node:events";
import assert from "node:assert/strict";
import {resolve} from "node:path";
const bundled=await build({stdin:{contents:`
  import * as db from "./src/features/pos/offline/db.ts";
  import * as resume from "./src/features/pos/offline/resume.ts";
  import * as auth from "./src/api/axios.ts";
  import {useOfflineStore} from "./src/features/pos/offline/offlineStore.ts";
  import {useSessionStore} from "./src/auth/sessionStore.ts";
  import {compareQueue,protect,unlock,queueCopy} from "./src/features/pos/offline/protection.ts";
  Object.assign(window,{db,resume,auth,useOfflineStore,useSessionStore,compareQueue,protect,unlock,queueCopy});
  navigator.serviceWorker.register("/sw.js");
`,resolveDir:process.cwd()},alias:{"@":resolve("src")},format:"esm",bundle:true,write:false,platform:"browser",
  loader:{".svg":"empty",".css":"empty"},define:{"import.meta.env":"{}","process.env.NODE_ENV":'"production"'}});
const sw=await readFile("public/sw.js");
const shell='<script src="/config.js"></script><script type="module" src="/assets/qa.js"></script>';
const production=process.env.EZPOS_BROWSER_DIST;
const assets=new Map();
if(production){
  assets.set("/index.html",await readFile(resolve(production,"index.html")));
  assets.set("/offline-shell.json",await readFile(resolve(production,"offline-shell.json")));
  for(const file of await readdir(resolve(production,"assets"))){
    if(/\.(css|js|woff2)$/.test(file))assets.set("/assets/"+file,await readFile(resolve(production,"assets",file)));
  }
}
let contacts=0,broken=true;
const server=createServer((req,res)=>{
  const name=req.url.split("?")[0];
  if(name.startsWith("/api/")){contacts++;res.writeHead(403);res.end();return;}
  if(name==="/offline-shell.json"){
    res.setHeader("Content-Type","application/json");
    res.end(broken?JSON.stringify(["assets/qa.js","assets/missing.js"]):assets.get(name)??JSON.stringify(["assets/qa.js"]));return;
  }
  if(name==="/assets/missing.js"){res.writeHead(404);res.end();return;}
  if(production&&name==="/"){
    res.setHeader("Content-Type","text/html");res.end(assets.get("/index.html"));return;
  }
  if(assets.has(name)){
    res.setHeader("Content-Type",name.endsWith(".woff2")?"font/woff2":name.endsWith(".css")?"text/css":name.endsWith(".js")?"text/javascript":"text/html");
    res.end(assets.get(name));return;
  }
  res.setHeader("Content-Type",name.endsWith(".js")?"text/javascript":"text/html");
  res.end(name==="/sw.js"?sw:name==="/config.js"?'window.ezposConfig={storeMode:true,apiUrl:"/api"};':
    name==="/assets/qa.js"?bundled.outputFiles[0].contents:shell);
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
let browser;
try{
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext();
  const page=await context.newPage();
  page.on("console",message=>{if(message.type()==="error"&&!message.text().includes("Failed to load resource"))console.log(message.text().slice(0,600));});
  page.on("requestfailed",req=>{if(req.url().includes("/assets/"))console.log("Missing asset",new URL(req.url()).pathname);});
  page.on("pageerror",err=>console.log(err.message.slice(0,160)));
  page.setDefaultTimeout(12000);
  const home="http://127.0.0.1:"+server.address().port;
  await page.goto(home+(production?"/?store-login":""));
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  await page.reload();
  if(production){
    await page.getByText(/Cannot reach the store server/).waitFor();
    await page.addScriptTag({type:"module",url:home+"/assets/qa.js"});
  }
  await page.waitForFunction(async()=>!!window.resume&&!!await caches.match("/assets/qa.js"));
  contacts=0;
  const phrase="synthetic-browser-only-passphrase";
  const prepare=(verified=true)=>page.evaluate(async ({key,verified})=>{
    const {db,resume}=window;
    db.bindSessionScope(11,22);db.bindOutboxScope(33,44);
    localStorage.setItem("ezpos.station./api.22.33","44");
    const destination=location.origin+"/api";
    await db.idbPut(db.STORE_PRODUCTS,{scope:db.registerScope("products"),destination,cachedAt:new Date().toISOString(),data:[]});
    const now=Date.now(),deadline=new Date(now+3600000).toISOString();
    const c={canSell:verified,verifiedAt:now,receivedAt:now,accessUntil:deadline,stationExpires:deadline,
      checkedScope:db.registerScope("outbox"),checkedDestination:destination,user:11,business:22,
      location:33,ready:true,store:true,expires:deadline};
    const session={user:{id:11},businessId:22,activeLocationId:33,locations:[{id:33,name:"QA"}],
      permissions:["pos.view","pos.create_sale","pos_terminal.manage"],businessMode:"physical_only"};
    await resume.prepareResume(key,session,c,44);
    const row={clientSaleId:"original",scope:c.checkedScope,destination,status:"pending",payload:{amount:15}};
    await db.putOutboxEntry(row);
    const copy=window.queueCopy(await db.listOutbox(),row.scope,destination);
    const saved=await window.protect(copy,key,"queue");
    const compared=window.compareQueue(await window.unlock(saved,key,"queue"),await db.listOutbox(),row.scope,destination);
    if(compared.matched!==1)throw Error("queue mismatch");
  },{key:phrase,verified});
  await assert.rejects(prepare(false),/Reconnect and verify this cashier and counter/);
  await assert.rejects(prepare(),/Incomplete POS download|Reload the current POS build/);
  assert.equal(await page.evaluate(()=>localStorage.getItem("ezpos.resume.v1")),null);
  broken=false;
  await prepare();
  const open=()=>page.evaluate(async key=>{try{await window.auth.resumePreparedCounter(key);return true;}catch{return false;}},phrase);
  assert.equal(await open(),false,"A reachable server denied access");
  assert.equal(contacts,1);
  if(production){
    // The real preparation path must populate every lazy chunk before disconnect.
    assert.equal(await page.evaluate(async()=>{
      const names=await (await fetch("/offline-shell.json")).json();
      return (await Promise.all(names.map(n=>caches.match("/"+n)))).every(Boolean);
    }),true);
    await context.setOffline(true);
    await page.goto("http://127.0.0.1:"+server.address().port+"/?store-login");
    await page.getByPlaceholder("Offline passphrase").fill(phrase);
    await page.getByRole("button",{name:/Resume cash/}).click();
    await page.getByRole("button",{name:"Synchronization status"}).waitFor({timeout:7500}).catch(async error=>{
      console.log((await page.locator("body").innerText()).slice(0,350));throw error;
    });
    await page.getByRole("button",{name:"Synchronization status"}).click();
    await page.getByText("Check original receipt · amount unavailable").waitFor();
    console.log("PASS production POS cash checkout status and incomplete legacy receipt visible in offline Chromium");
  }else{
  await context.setOffline(true);
  await page.reload({waitUntil:"load"});
  await page.waitForFunction(()=>!!window.resume);
  const redirect=page.waitForURL("**/?store-login");
  await page.evaluate(async()=>{await window.auth.bootstrapSession().catch(()=>{});}).catch(()=>{});
  await redirect;
  await page.waitForFunction(()=>!!window.resume);
  await page.evaluate(()=>localStorage.setItem("ezpos.station./api.22.33","45"));
  assert.equal(await open(),false,"changed station");
  await page.evaluate(()=>localStorage.setItem("ezpos.station./api.22.33","44"));
  await page.evaluate(()=>{window.realNow=Date.now;Date.now=()=>window.realNow()+9*3600000;});
  assert.equal(await open(),false,"expired access");
  await page.evaluate(()=>{Date.now=window.realNow;});
  assert.equal(await open(),true,"prepared station resumes");
  assert.deepEqual(await page.evaluate(async()=>[window.auth.getAccessToken(),window.useOfflineStore.getState().online,
    window.useSessionStore.getState().permissions,(await window.db.listOutbox()).length]),[null,false,["pos.view","pos.create_sale"],1]);
  await page.evaluate(()=>window.auth.clearSession());
  assert.equal(await open(),false,"cleared session");
  assert.equal(contacts,1,"no operations sent on resume");
  console.log("PASS Chromium offline reload, assignment, denial, expiry, least privilege, logout and encrypted queue comparison");
  }
}finally{await browser?.close();server.closeAllConnections();server.close();}
