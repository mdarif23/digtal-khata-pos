import { useState } from "react";
import api,{onStoreServer} from "@/api/axios";
import {CaseIntake} from "./WorkdayReview";
import { usePermissions } from "@/hooks/usePermissions";
import { usePrintReceipt } from "@/features/pos/hooks/usePrintReceipt";
import type { SaleReceiptData } from "@/features/pos/types/receipt.types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Match={
  sale_id:number; origin_uuid:string; store_invoice:string|null; confirmed_invoice:string|null;
  provisional:string|null; status:string; currency:string; total:string; original_due:string;
  current_due:string; change:string; delivery_state:string; reviews:number;
};
type Group={
  origin_generation:number|null;counter_id:number|null;register_id:number|null;shift_id:number|null;
  receipts:number;currency:string;delivery_state:string;total:number;tax:number;cash_received:number;
  discounts:number;delivery:number;charges:number;due:number;outstanding:number;change:number;
  difference:number;tenders:Record<string,number>;stock:Record<string,number>;cancelled:number;refunded:number;
};
const amount=(n:number|string)=>Number(n).toFixed(2);

type ReviewRequest={origin:string;requestId:string;reason:string;type:string;id?:number};
function ReviewForm({origin,busy,onSave}:{origin:string;busy:boolean;onSave:(body:ReviewRequest)=>void}){
  const [type,setType]=useState("note");
  const [reason,setReason]=useState("");
  const [id,setId]=useState("");
  // Keep the same key across a lost response. Editing a field starts a new request.
  const [key,setKey]=useState("");
  return <details>
    <summary className="cursor-pointer">Add a review or link a correction</summary>
    <form className="space-y-2 py-2" onSubmit={e=>{
      e.preventDefault();
      const requestId=key || crypto.randomUUID();
      setKey(requestId);
      onSave({origin,requestId,type,reason:reason.trim(),...(type==="note"?{}:{id:Number(id)})});
    }}>
      <p>This adds a permanent record. It does not transfer funds or change the sale.</p>
      <label className="block">Review type
        <select className="mx-2 rounded border bg-background p-1" value={type} disabled={busy}
          onChange={e=>{setType(e.target.value);setId("");setKey("");}}>
          <option value="note">Review note</option><option value="collection">Posted collection</option>
          <option value="void">Voided sale</option><option value="refund">Posted refund</option>
        </select>
      </label>
      {type!=="note" && <label className="block">
        {type==="collection"?"Payment ID":type==="void"?"Voided sale ID":"Refund ID"}
        <Input required type="number" min={1} step={1} disabled={busy} value={id} onChange={e=>{setId(e.target.value);setKey("");}}/>
      </label>}
      <label className="block">Reason for review
        <Input required minLength={8} maxLength={500} value={reason} disabled={busy}
          onChange={e=>{setReason(e.target.value);setKey("");}} placeholder="Explain what you verified. Omit payment details."/>
      </label>
      <Button type="submit" disabled={busy || reason.trim().length<8}>Save review</Button>
    </form>
  </details>;
}

export function ReceiptReview(){
  const {hasPermission}=usePermissions();
  const canRead=hasPermission("sales.view");
  const canReport=hasPermission("reports.sales.view");
  const [day,setDay]=useState("");
  const [query,setQuery]=useState("");
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [matches,setMatches]=useState<Match[]>([]);
  const [groups,setGroups]=useState<Group[]>([]);
  const {printReceipt}=usePrintReceipt();
  if(!canRead && !canReport) return null;
  async function run(action:()=>Promise<void>){
    if(busy) return;
    setBusy(true);
    setMessage("");
    try {await action();}
    catch { setMessage("Unable to finish. Check the branch, access and connection before retrying."); }
    finally {setBusy(false);}
  }
  async function find(){
    setMatches([]);
    const {data}=await api.get<{data:Match[]}>("/sales/receipts/lookup",{params:{reference:query.trim()}});
    setMatches(data.data);
    if(!data.data.length) setMessage("No matching receipt in this branch. Check the original reference or pending browser queue.");
  }
  async function saveReview(body:ReviewRequest){
    try {
      await api.post("/sales/receipts/reviews",body);
    } catch {
      setMessage("Could not confirm this review. Check the correction ID and access, then retry without editing.");
      return;
    }
    setMatches(current=>current.map(m=>m.origin_uuid===body.origin?{...m,reviews:m.reviews+1}:m));
    setMessage("Review saved. The original receipt is unchanged.");
  }
  async function reconcile(){
    setGroups([]);
    const {data}=await api.get<{data:{day:string;groups:Group[]}}>("/sales/receipts/daily",{params:day?{day}:{}});
    setDay(data.data.day);
    setGroups(data.data.groups);
    if(!data.data.groups.length) setMessage("No recorded receipts for this business day.");
  }
  async function copy(match:Match){
    const {data}=await api.get<SaleReceiptData>("/sales/"+match.sale_id+"/receipt");
    if(data.saleId!==match.sale_id) throw new Error("Receipt changed");
    const reference=match.store_invoice ?? match.confirmed_invoice;
    const note=[match.provisional,match.store_invoice,match.confirmed_invoice,match.status,data.note].filter(Boolean).join(" · ");
    await printReceipt({...data,invoiceNumber:reference ?? data.invoiceNumber,note},{reprint:true});
  }
  return <section aria-label="Receipt review" className="space-y-4 rounded-xl border p-4">
    <h3 className="font-semibold">Receipt review</h3>
    {canRead && <>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();void run(find);}}>
        <label className="min-w-48 flex-1 text-sm">Original reference
          <Input value={query} disabled={busy} placeholder="OFF reference, invoice, browser key or sale ID"
            onChange={e=>{setQuery(e.target.value);setMatches([]);}}/>
        </label>
        <Button type="submit" disabled={busy || !query.trim()}>Find receipt</Button>
      </form>
      {matches.map(m=><article key={m.origin_uuid} className="space-y-1 rounded-lg border p-3 text-sm">
        <p className="font-medium">{[m.provisional,m.store_invoice,m.confirmed_invoice].filter(Boolean).join(" → ")} · {m.delivery_state} · {m.status}</p>
        <p className="break-all">{m.origin_uuid}</p>
        <p>{m.currency} {amount(m.total)} · Change {amount(m.change)} · Original due {amount(m.original_due)} · Current due {amount(m.current_due)} · Reviews {m.reviews}</p>
        <Button type="button" variant="outline" disabled={busy} onClick={()=>void run(()=>copy(m))}>Print copy</Button>
        {onStoreServer()&&<CaseIntake origin={m.origin_uuid}/>}
        {hasPermission("sales.void") && <ReviewForm key={m.reviews} origin={m.origin_uuid} busy={busy}
          onSave={body=>void run(()=>saveReview(body))}/>}
      </article>)}
    </>}
    {canReport && <>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">Business date
          <Input type="date" disabled={busy} value={day} onChange={e=>{setDay(e.target.value);setGroups([]);}}/>
        </label>
        <Button type="button" disabled={busy} variant="outline" onClick={()=>void run(reconcile)}>Check daily totals</Button>
      </div>
      <p className="text-sm text-muted-foreground">Amounts at checkout. Collections and returns can change the outstanding balance. Pending browser sales appear after upload to this server.</p>
      {groups.map((g,index)=><article key={index} className="rounded-lg border p-3 text-sm">
        <strong>{g.delivery_state} · {g.receipts} receipts · {g.currency} {amount(g.total)}</strong>
        <p>Generation {g.origin_generation ?? "—"} · Counter {g.counter_id ?? "—"} · Register {g.register_id ?? "—"} · Shift {g.shift_id ?? "—"}</p>
        <p>{Object.entries(g.tenders).map(([key,n])=>key+" "+amount(n)).join(" · ")}</p>
        <p>Cash received {amount(g.cash_received)} · Change {amount(g.change)} · Due {amount(g.due)} · Outstanding {amount(g.outstanding)}</p>
        <p>Tax {amount(g.tax)} · Discounts {amount(g.discounts)} · Charges {amount(g.charges)} · Delivery {amount(g.delivery)}</p>
        <p>Cancelled {g.cancelled} · Refunded {g.refunded} · Payment difference {amount(g.difference)}</p>
        <details><summary>Stock changes by variant</summary>
          {Object.entries(g.stock).map(([id,n])=><div key={id}>#{id} · {n}</div>)}
        </details>
      </article>)}
    </>}
    <p role="status" className="text-sm">{busy?"Checking…":message}</p>
  </section>;
}
