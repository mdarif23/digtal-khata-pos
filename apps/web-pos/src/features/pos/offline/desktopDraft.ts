import { useSyncExternalStore } from "react";

// A separate indicator keeps ordinary edits distinct from frozen payments.
// No draft data or customer identifiers are stored in this notification.
type State = "normal" | "restored" | "failed";
let current:State="normal";
const listeners=new Set<()=>void>();
function subscribe(listener:()=>void){
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
function signal(next:State){
  if(current===next)return;
  current=next;
  for(const listener of listeners)listener();
}
export function useDesktopDraft(){
  return useSyncExternalStore(subscribe,()=>current);
}
export function restoredDraft(){
  if(window.ezposDesktop?.checkpointCart)signal("restored");
}

export function checkpointDraft(cart:unknown[],key:string|null){
  const bridge=window.ezposDesktop;
  if(!bridge?.checkpointCart)return false;
  try{
    if(!bridge.checkpointCart(cart,key))throw Error();
    if(!cart.length||current==="failed")signal("normal");
  }catch{signal("failed");}
  return true;
}
