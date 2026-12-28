import { useCallback, useEffect, useRef, useState } from "react";
import { offlineCash } from "@ezpos/pos-core";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useCartStore } from "../../stores/useCartStore";

const money=(n:number)=>(n/100).toFixed(2);
const labels:Record<offlineCash.Slot["state"],string>={
  request:"Check reservation", ready:"Reserved", pending:"Cash saved · upload pending",
  ack:"Invoice saved · confirmation pending", confirmed:"Confirmed", returning:"Return pending", released:"Returned",
};

export function WindowsOfflineCash({online,blocked,adjusted,reset,refresh}:{
  online:boolean; blocked:boolean; adjusted:boolean; reset:()=>void; refresh:()=>void;
}){
  const cart=useCartStore(s=>s.cart);
  const [open,show]=useState(false);
  const [slots,set]=useState<offlineCash.Slot[]>([]);
  const [busy,wait]=useState(false);
  const [error,warn]=useState("");
  const [selected,pick]=useState("");
  const [cash,tender]=useState("");
  const running=useRef(false);
  const failures=useRef(0);
  const api=window.ezposDesktop!.offlineCash;
  const pending=slots.filter(s=>s.state!=="ready" && s.state!=="confirmed");
  const run=useCallback(async(action:string,params:object={})=>{
    if(running.current)return;
    running.current=true;
    wait(true);
    warn("");
    try {
      const next=await api({action,...params});
      set(next);
      if(action!=="list") failures.current=0;
      if(action==="sell" || action==="reserve" || action==="return"){
        pick(""); tender("");
        if(action==="reserve") reset();
      }
      if(action==="sync" || action==="reserve")refresh();
    } catch {
      if(action==="sync") failures.current=Math.min(3,failures.current+1);
      warn("Check the reservation, shift and connection. Sync before retrying. Keep any saved receipt.");
      try {set(await api({action:"list"}));} catch {warn("Cannot read local receipts. Stop checkout and verify storage.");}
    } finally {running.current=false;wait(false);}
  },[api,reset,refresh]);
  const current=useRef(run);
  current.current=run;
  useEffect(()=>{void current.current(online?"sync":"list");},[online]);
  // A USB link or local server can recover without a browser online event.
  // Reconcile saved operations only. Never synthesize a new cash command.
  const canRetry=online && pending.length>0 && !blocked && !selected && !cart.length && !busy;
  useEffect(()=>{
    if(!canRetry)return;
    const resume=()=>{
      if(document.visibilityState==="visible" && !running.current) void current.current("sync");
    };
    const timer=window.setTimeout(resume,Math.min(60000,10000*2**failures.current));
    document.addEventListener("visibilitychange",resume);
    return ()=>{
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",resume);
    };
  },[canRetry,slots]);
  const eligible=online && !adjusted && !!cart.length && cart.length<=50 &&
    !cart.some(i=>i.uomConversionId || i.priceOverride || i.batchId || i.serialNumbers?.length ||
      i.markdownId || i.discount?.value || !Number.isInteger(i.quantity));
  const cashAmount=/^\d{1,8}(\.\d{1,2})?$/.test(cash)?Math.round(Number(cash)*100):0;
  return <>
    <Button variant="outline" size="sm" disabled={blocked} type="button"
      onClick={()=>{show(true);void run("list");}}>
      Offline cash{pending.length?" · "+pending.length+" pending":""}
    </Button>
    <Dialog open={open} onOpenChange={v=>{if(!busy){show(v);pick("");tender("");}}}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogTitle>Offline cash</DialogTitle>
        <DialogDescription>Reserve a walk-in basket while connected. Only whole base units and automatic offers qualify. Take cash once, before expiry.</DialogDescription>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy||!eligible||blocked||slots.some(s=>s.state==="request")}
            onClick={()=>run("reserve",{items:cart.map(i=>({variantId:i.variants[0]!.id!,quantity:i.quantity}))})}>
            Reserve basket
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={()=>run("sync")}>Sync receipts</Button>
        </div>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {!slots.length && <p className="text-sm text-muted-foreground">No reserved baskets on this register.</p>}
        {[...slots].reverse().sort((a,b)=>Number(a.state==="confirmed")-Number(b.state==="confirmed")).map(s=>{
          const t=s.ticket;
          return <section key={s.key} className="space-y-2 rounded-lg border p-3 text-sm">
            <div className="flex justify-between font-semibold"><span>{labels[s.state]}</span>{s.receipt?.invoice}</div>
            <p className="font-mono text-xs text-muted-foreground">{s.key}</p>
            {t && <>
              {offlineCash.priceLines(t).map(i=><div className="flex justify-between" key={i.variantId}>
                <span>{i.name}</span><span>{i.quantity} × {i.price.toFixed(2)}</span>
              </div>)}
              {t.offers?.map((o,i)=><div className="text-emerald-700" key={i}>{o.name} · −{money(o.amount)}</div>)}
              <p>Subtotal {money(t.subtotal!)} · Saved {money(t.savings!)} · VAT {t.vat.toFixed(2)}</p>
              <strong>BDT {money(t.poisha)}</strong>
              {s.payment && <p>Cash {money(s.payment.cash)} · Change {money(s.payment.cash-t.poisha)} · {new Date(s.payment.at).toLocaleString()}</p>}
              {s.state==="ready" && <>
                <p>Expires {new Date(t.expires).toLocaleString()}</p>
                {selected===s.key ? <>
                  <label>Cash received (BDT)
                    <input className="ml-2 rounded border p-2" inputMode="decimal" autoFocus value={cash}
                      onChange={e=>tender(e.target.value)}/>
                  </label>
                  <p>Change {money(Math.max(0,cashAmount-t.poisha))}</p>
                  <Button type="button" disabled={busy||blocked||cashAmount<t.poisha} onClick={()=>run("sell",{key:s.key,cash:cashAmount})}>Confirm cash</Button>
                </> : <div className="flex gap-2">
                  <Button type="button" disabled={busy||blocked||!!cart.length} onClick={()=>{pick(s.key);tender("");}}>Take cash</Button>
                  <Button type="button" variant="outline" disabled={busy} onClick={()=>{
                    if(window.confirm("Return this unused basket? It cannot be sold after return.")) void run("return",{key:s.key});
                  }}>Return unused</Button>
                </div>}
              </>}
            </>}
          </section>;
        })}
      </DialogContent>
    </Dialog>
  </>;
}
