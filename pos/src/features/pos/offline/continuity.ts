import {idbGet,idbPut,registerScope,STORE_CART,STORE_PRODUCTS} from "./db.js";

export type Connection={
  checkedScope?:string;checkedDestination?:string;
  queue?:string|null;store:boolean;ready:boolean;sweep:string|null;expires:string|null;bridge:string|null;
  pending:number;disputed:number;shiftError:boolean;business:number;user:number;location:number;
};
export function destination(){
  const config=(window as {ezposConfig?:{apiUrl?:string}}).ezposConfig;
  return new URL(config?.apiUrl||import.meta.env.VITE_API_URL||"http://localhost:3000/api",location.origin).href.replace(/\/+$/,"");
}
export function fresh(value:string|null,limit:number,now=Date.now()){
  if(!value)return false;
  const age=now-Date.parse(value);
  return age>=0 && age<limit;
}
export function sameCounter(c:Connection,scope:string){
  return scope.startsWith("outbox:"+c.user+":"+c.business+":l"+c.location+":t");
}
export async function checkOfflineReady(connection:Connection|null){
  const now=Date.now();
  const scope=registerScope("outbox");
  if(!connection?.ready || connection.checkedScope!==scope || connection.checkedDestination!==destination() ||
    !sameCounter(connection,scope) || !/:t[1-9]\d*$/.test(scope) ||
    (connection.store && !(Date.parse(connection.expires??"")>now)))
    throw new Error("Reconnect and verify this cashier and counter before accepting cash.");
  const storage=await navigator.storage?.estimate?.();
  if(storage?.quota!=null && storage.usage!=null && storage.quota-storage.usage<2*1024*1024)
    throw new Error("Storage is low. Keep the queue and free space outside the browser.");
  const product=await idbGet<{cachedAt:string;destination?:string}>(STORE_PRODUCTS,registerScope("products"));
  if(product?.destination!==destination()||!fresh(product.cachedAt,24*3600000,now))
    throw new Error("Refresh this counter's catalog before accepting offline cash.");
  const key=registerScope("write-test");
  await idbPut(STORE_CART,{scope:key,now});
  if((await idbGet<{now:number}>(STORE_CART,key))?.now!==now || scope!==registerScope("outbox") || connection.checkedDestination!==destination())
    throw new Error("The register changed or local storage could not be verified.");
}
