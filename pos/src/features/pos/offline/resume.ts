import {idbGet,idbPut,registerScope,STORE_CART} from "./db.js";
import {checkOfflineReady,destination,fresh,type Connection} from "./continuity.js";
import {protect,unlock} from "./protection.js";
import type {SessionState} from "../../../auth/sessionStore.js";

const marker="ezpos.resume.v1";
export function forgetResume(){
  try{localStorage.removeItem(marker);}catch{/* unavailable storage cannot resume */}
}
type Resume={
  id:string;created:string;end:number;station:number;connection:Connection;
  branch:SessionState["locations"][number];permissions:string[];
  businessMode:SessionState["businessMode"];name:string;
};
async function cacheCheckout(){
  // Pin the fallback page only once all of this build's code is available.
  const cache=await caches.open("ezpos-shell-v5");
  const options={cache:"no-store",redirect:"error",signal:AbortSignal.timeout(60000)} as const;
  const [index,manifest]=await Promise.all([fetch("/index.html",options),fetch("/offline-shell.json",options)]);
  if(!index.ok||!manifest.ok||!(await cache.match("/config.js")))throw Error("Store shell unavailable.");
  const files:unknown=await manifest.json();
  const entry=document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src");
  if(!entry||!Array.isArray(files)||files.length>2000||!files.includes(entry.slice(1))||
    !files.every(name=>typeof name==="string"&&/^assets\/[\w.-]+\.(js|css|woff2)$/.test(name))||
    !(await index.clone().text()).includes('src="'+entry+'"'))throw Error("Reload the current POS build.");
  let next=0;
  await Promise.all(Array.from({length:6},async()=>{
    while(next<files.length){
      const path="/"+files[next++];
      if(await cache.match(path))continue;
      const response=await fetch(path,options);
      if(!response.ok||response.headers.get("Content-Type")?.includes("text/html"))throw Error("Incomplete POS download.");
      await cache.put(path,response);
    }
  }));
  await cache.put("/index.html",index);
}
export async function prepareResume(passphrase:string,session:SessionState,c:Connection|null,station:number|null){
  if(!station||!c?.store||session.user?.id!==c.user||session.businessId!==c.business||session.activeLocationId!==c.location)
    throw Error("Check your store session.");
  const branch=session.locations.find(l=>l.id===c.location);
  if(!branch||!navigator.serviceWorker?.controller||!(await caches.match("/index.html"))||!(await caches.match("/config.js")))
    throw Error("Reload the POS while connected to prepare this PC.");
  await checkOfflineReady(c);
  const allowed=["pos.view","pos.create_sale","products.view","inventory.view","taxes.view","customers.view","receipt_settings.view"];
  const permissions=allowed.filter(p=>session.permissions.includes(p)||session.permissions.includes("*"));
  if(!permissions.includes("pos.create_sale")||!permissions.includes("pos.view"))throw Error("Cashier permission required.");
  await cacheCheckout();
  await checkOfflineReady(c);
  const id=crypto.randomUUID();
  const resume:Resume={id,created:new Date().toISOString(),end:Math.min(Date.now()+8*3600000,Date.parse(c.expires??"")),
    station,branch,permissions,businessMode:session.businessMode,connection:c,name:session.user.fullName??""};
  const bytes=await protect(resume,passphrase,"resume");
  if(registerScope("outbox")!==c.checkedScope || destination()!==c.checkedDestination)throw Error("Verify counter again.");
  await idbPut(STORE_CART,{scope:marker,bytes});
  localStorage.setItem(marker,id);
  return resume.end;
}
export async function readResume(passphrase:string){
  const saved=await idbGet<{bytes:Uint8Array}>(STORE_CART,marker);
  if(!saved)throw Error("No prepared operator.");
  const data=await unlock(saved.bytes,passphrase,"resume") as Resume;
  const c=data.connection;
  if(!data.id||localStorage.getItem(marker)!==data.id||!fresh(data.created,8*3600000)||!(data.end>Date.now())||
    !c.store||!(Date.parse(c.expires??"")>Date.now())||c.location!==data.branch.id||destination()!==c.checkedDestination||
    c.checkedScope!=="outbox:"+c.user+":"+c.business+":l"+c.location+":t"+data.station)
    throw Error("Check this counter and expiry.");
  return data;
}
