import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useCustomerStore } from "@/store/useCustomerStore";
import { formatCurrency } from "@/lib/format";
import api from "@/api/axios";

type Summary={
  suggestedBundles?:{id:number;name:string;matches:string[]}[];
  history?:import("@ezpos/pos-core").CustomerHistory;
  points:number|null;
  storeCredit:number|null;
  credit:{outstanding:number;available:number|null;creditLimit:number|null}|null;
  products:{name:string;sku:string|null;variantId:number;purchases:number}[]|null;
};
type Props={add:(variantId:number)=>Promise<void>};

export function WindowsCustomer({add}:Props){
  const id=useCustomerStore(s=>s.showCustomerInfo?.id);
  return id && id>0 ? <CustomerPanel key={id} customerId={id} add={add}/> : null;
}

function CustomerPanel({customerId,add}:Props & {customerId:number}){
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<Summary>();
  const [error,setError]=useState(false);
  const [adding,setAdding]=useState(false);
  const [before,page]=useState<number>();
  function load(cursor?:number) {
    setError(false);
    setData(undefined);
    page(cursor);
  }
  useEffect(()=>{
    if(!open) return;
    const controller=new AbortController();
    api.post<{data:Summary}>("/auth/device/register/lookup",{action:"customer",customerId,before},{signal:controller.signal})
      .then(res=>{if(!controller.signal.aborted)setData(res.data.data);})
      .catch(()=>{if(!controller.signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[customerId,open,before]);
  return <div className="mt-2 text-sm">
    <Button type="button" size="sm" variant="outline" aria-expanded={open}
      onClick={()=>{load();setOpen(!open);}}>Customer balances and Buy again</Button>
    {open && <div className="mt-1 max-h-40 space-y-1 overflow-auto rounded border p-2">
      {error ? <p role="alert">Customer information unavailable. Reopen to retry.</p>
       : !data ? <p role="status">Checking customer…</p> : <>
        {data.points!==null && <p>Loyalty points · {data.points}</p>}
        {data.storeCredit!==null && <p>Store credit · {formatCurrency(data.storeCredit)}</p>}
        {data.credit && <p>Outstanding · {formatCurrency(data.credit.outstanding)}
          {data.credit.available!==null && " · Available credit "+formatCurrency(data.credit.available)}</p>}
        {data.products===null ? <p>Purchase suggestions unavailable.</p> :
         data.products.length===0 ? <p>No eligible purchases at this branch.</p> :
         data.products.map(p=><div key={p.variantId} className="flex items-center justify-between gap-2">
           <span>{p.name} {p.sku} · Bought {p.purchases}×</span>
           <Button type="button" size="sm" variant="outline" disabled={adding}
             onClick={()=>{setAdding(true);void add(p.variantId).finally(()=>setAdding(false));}}>Add</Button>
         </div>)}
        {data.suggestedBundles?.map(o=><div key={o.id} className="flex items-center justify-between gap-2">
          <span>{o.name} · Bought before · {o.matches.join(", ")}</span>
          <Button type="button" variant="outline" size="sm" onClick={()=>{
            const button=document.querySelector<HTMLButtonElement>('[data-register-offer="'+o.id+'"]');
            if(!button) {setError(true);return;}
            button.focus();
          }}>Review bundle</Button>
        </div>)}
        {data.history && <section className="space-y-2 border-t pt-2">
          <h3 className="font-semibold">Transaction history · This branch</h3>
          {!data.history.entries.length && <p>No counter sales found.</p>}
          {data.history.entries.map(row=><article key={row.id} className="rounded bg-muted/50 p-2">
            <p className="font-medium">{row.invoice} · {row.status}{row.delivery && " · Delivery"}</p>
            <p>{row.date} · Total {formatCurrency(row.total)}</p>
            {row.payments.map((p,i)=><p key={i}>{p.method.replaceAll("_"," ")} · {formatCurrency(p.amount)}</p>)}
            {row.due>0 && <p>Due {formatCurrency(row.due)}</p>}
            {row.refunded>0 && <p>Refunded {formatCurrency(row.refunded)}</p>}
          </article>)}
          {data.history.more && <Button type="button" size="sm" variant="outline"
            onClick={()=>load(data.history?.entries.at(-1)?.id)}>Older transactions</Button>}
          {before && <Button type="button" size="sm" variant="outline" onClick={()=>load()}>Latest transactions</Button>}
        </section>}
      </>}
    </div>}
  </div>;
}
