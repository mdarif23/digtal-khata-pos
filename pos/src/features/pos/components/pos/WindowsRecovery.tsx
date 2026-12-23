import { useEffect, useState } from "react";
import { stockAge } from "@ezpos/pos-core";
import { Button } from "@/components/ui/button";
import { checkpointDraft, useDesktopDraft } from "../../offline/desktopDraft.js";
import { useCartStore } from "../../stores/useCartStore.js";

type Status=Awaited<ReturnType<NonNullable<NonNullable<Window["ezposDesktop"]>["recovery"]>>>;

// Display counts only. Each original dialog still owns its guarded recovery
// command and one immutable key. Reading this strip never retries a write.
export function recoveryLabels(status:Status) {
  return [
    status.foreignSale && "A different sign-in has a pending checkout",
    status.sale && "Original checkout",
    status.register && "Register",
    status.trade && "Payments & returns",
    status.office && "Reports",
    status.stock && "Stock",
    status.offline>0 && "Offline cash · "+status.offline+" to sync",
    status.reserved>0 && "Offline cash · "+status.reserved+" reserved",
  ].filter(Boolean).join(" / ");
}

export function WindowsRecovery(){
  const [status,setStatus]=useState<Status|null>();
  const [checking,setChecking]=useState(0);
  const draft=useDesktopDraft();
  const bridge=window.ezposDesktop;
  useEffect(()=>{
    const read=bridge?.recovery;
    if(!read)return;
    let active=true, timer:ReturnType<typeof setTimeout>;
    async function refresh(){
      try{
        const state=await read!();
        if(active)setStatus(state);
      }catch{if(active)setStatus(null);}
      if(active)timer=setTimeout(refresh,2500);
    }
    void refresh();
    return ()=>{active=false;clearTimeout(timer);};
  },[bridge,checking]);
  const summary=status && recoveryLabels(status);
  return <>
    {draft==="failed" && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      Draft not saved. Keep this window open and verify storage before taking payment.
      <Button type="button" size="sm" variant="outline" onClick={()=>{
        const state=useCartStore.getState();
        checkpointDraft(state.cart,state.checkoutIdempotencyKey);
      }}>Retry saving draft</Button>
    </div>}
    {draft==="restored" && !status?.trade && !status?.sale && <span role="status" className="text-sm">
      Unpaid draft restored. Review stock, customer, discounts and delivery before payment.
    </span>}
    {bridge?.recovery && <div className="flex flex-wrap items-center gap-2 text-sm">
      <span role={summary || status===null ? "alert":"status"}>
        {status===null ? "Cannot read recovery status. Check local storage." :
          status===undefined ? "Checking recovery…" :
          summary ? "Review before closing · "+summary : "No pending actions on this register"}
      </span>
      {(status===null || !!summary) && <Button type="button" variant="outline" size="sm" onClick={()=>setChecking(i=>i+1)}>Recheck status</Button>}
    </div>}
  </>;
}

export function WindowsStockAge({checkedAt,failed}:{checkedAt:number|undefined;failed:boolean}){
  const [,tick]=useState(0);
  useEffect(()=>{
    const timer=setInterval(()=>tick(i=>i+1),15_000);
    return ()=>clearInterval(timer);
  },[]);
  const age=stockAge(checkedAt);
  const warning=failed||age!=="fresh";
  return <span role={warning?"alert":"status"} className={"text-xs "+(warning?"font-semibold text-destructive":"text-muted-foreground")}>
    {age==="unknown" ? "Stock unverified" : "Stock checked "+new Date(checkedAt!).toLocaleString()}
    {warning && " · Reconnect and refresh before relying on availability."}
  </span>;
}
