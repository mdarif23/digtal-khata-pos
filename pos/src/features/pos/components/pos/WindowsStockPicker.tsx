import { useEffect, useState } from "react";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import type { BatchOption } from "./BatchPickerDialog";

type Choice={batchScan?:string;expiringSoon?:boolean;id:number;code:string;batchId:number;batch:string;expiry:string|null;available:number};
type Page={items:Choice[];more:boolean};
type Props={variantId:number|undefined;close:()=>void} & (
  {kind:"batch";selected:number|null;apply:(batch:BatchOption)=>void} |
  {kind:"serial";selected:string[];apply:(serials:string[])=>boolean|void}
);

export function WindowsStockPicker(props:Props) {
  const {variantId,kind,close}=props;
  const [picked,setPicked]=useState(kind==="serial"?props.selected:[]);
  const [query,setQuery]=useState("");
  const [request,setRequest]=useState({q:"",after:0});
  const [page,setPage]=useState<Page>();
  const [error,setError]=useState(false);
  const [busy,setBusy]=useState(true);
  const enabled=!!window.ezposDesktop?.tracking && !!variantId;
  useEffect(()=>{
    if(!enabled) return;
    const controller=new AbortController();
    setBusy(true);
    setError(false);
    api.post<{data:Page}>("/auth/device/register/lookup",
      {action:"stock",kind,variantId,...request},{signal:controller.signal})
      .then(({data:{data}})=>{
        if(!controller.signal.aborted) setPage(prev=>({
          items:request.after?[...(prev?.items??[]),...data.items]:data.items,more:data.more,
        }));
      })
      .catch(()=>{if(!controller.signal.aborted) setError(true);})
      .finally(()=>{if(!controller.signal.aborted) setBusy(false);});
    return ()=>controller.abort();
  },[variantId,kind,enabled,request]);

  function search(){
    setPage(undefined);
    setRequest({q:query.trim(),after:0});
  }
  function choose(row:Choice){
    if(props.kind==="batch"){
      props.apply({id:row.batchId,batchNumber:row.batch,quantityRemaining:Number(row.available),
        ...(row.batchScan && {batchScan:row.batchScan}),
        expiryDate:row.expiry,expiryStatus:row.expiringSoon?"expiring_soon":row.expiry?"valid":"no_expiry"});
      close();
    }else{
      setPicked(old=>old.includes(row.code)?old.filter(v=>v!==row.code):[...old,row.code]);
    }
  }
  const last=page?.items.at(-1);
  return <Dialog open onOpenChange={open=>{if(!open) close();}}>
    <DialogContent className="max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{kind==="batch"?"Choose batch":"Select serial numbers"}</DialogTitle>
        <DialogDescription>{enabled?"Connected stock for this branch. Availability is checked again at payment.":"Connected stock selection requires register and inventory access."}</DialogDescription>
      </DialogHeader>
      {enabled && <>
        {kind==="batch" && <p className="text-sm">Earliest expiry first. Scan the EZB batch label for restricted stock.</p>}
        <div className="flex gap-2">
          <Input aria-label="Stock number" placeholder={kind==="batch"?"Batch number":"Serial number"} maxLength={100}
            value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{
              if(e.key==="Enter"){e.preventDefault();e.stopPropagation();search();}
            }}/>
          <Button type="button" variant="outline" onClick={search}>Search stock</Button>
        </div>
        {props.kind==="serial" && <>
          <div className="flex flex-wrap gap-1">
            {picked.map(code=><Button type="button" size="sm" key={code} variant="secondary"
              onClick={()=>setPicked(old=>old.filter(n=>n!==code))}>{code} ×</Button>)}
          </div>
          <Button type="button" disabled={busy||error||!picked.length||picked.length>100}
            onClick={()=>{if(props.apply(picked)!==false) close();}}>Apply serials ({picked.length}/100)</Button>
        </>}
        {busy && <p role="status">Checking stock…</p>}
        {error && <p role="alert">Stock unavailable. Check the connection and search again.</p>}
        {!busy && !error && page?.items.length===0 && <p>No eligible stock found.</p>}
        {page?.items.map(row=>{
          const selected=kind==="batch"?props.selected===row.batchId:picked.includes(row.code);
          return <Button key={row.id} type="button" className="h-auto justify-start whitespace-normal break-all text-left"
            aria-pressed={selected} variant={selected?"default":"outline"}
            disabled={busy||error||(kind==="serial"&&!selected&&picked.length>=100)} onClick={()=>choose(row)}>
            {row.code} · {kind==="serial"?row.batch:"#"+row.batchId+" · "+row.available+" available"}
            {row.expiry && " · Expires "+row.expiry}
            {row.expiringSoon && " · Expires soon"}{row.batchScan && " · Label verified"}
          </Button>;
        })}
        {page?.more && last && <Button type="button" disabled={busy||error} variant="outline"
          onClick={()=>setRequest({q:request.q,after:last.id})}>Load more stock</Button>}
      </>}
    </DialogContent>
  </Dialog>;
}
