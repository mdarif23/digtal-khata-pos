import {StoreHealth,printerWarning,type Health} from "./StoreHealth";
import {StoreWork} from "./StoreWork";
import {ManagerRecovery} from "./ManagerRecovery";
import {CashReturns} from "./CashReturns";
import {CaseReview,Signoff,type ReviewCase,type Close} from "./WorkdayReview";
import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import api,{onStoreServer} from "@/api/axios";
import {usePermissions} from "@/hooks/usePermissions";
import {useOfflineStore} from "@/features/pos/offline/offlineStore";
import {fresh,checkOfflineReady} from "@/features/pos/offline/continuity";
import {Button} from "@/components/ui/button";
import type {TerminalSummary} from "../terminals.api";

export function CounterHealth({compact=false}:{compact?:boolean}){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  const c=useOfflineStore(s=>s.connection);
  const failed=useOfflineStore(s=>s.checkingFailed);
  const checked=useOfflineStore(s=>s.checkedAt);
  const failedCount=useOfflineStore(s=>s.failedCount);
  const unsent=useOfflineStore(s=>s.pendingCount);
  const unknown=bn?"অজানা":"Unknown";
  const queue=fresh(c?.bridge??null,90000)?c?.queue:null;
  const printer=printerWarning(queue,!!bn)??(queue==="listed"?(bn?"তালিকায় আছে":"Queue listed"):queue==="missing"?(bn?"পাওয়া যায়নি":"Missing"):queue==="unavailable"?(bn?"যাচাই করা যায়নি":"Check failed"):unknown);
  const pc=bn?"এই পিসি":"PC";
  const store=bn?"দোকান":"Store";
  const cloud=bn?"ক্লাউড":"Cloud";
  const warning=failed||!c || !checked || Date.now()-checked>45000;
  const stale=c?.store&&!fresh(c.sweep,150000);
  const attention=c?.shiftError||c?.disputed||failedCount||printerWarning(queue,!!bn);
  const message=warning?(bn?"সংযোগ যাচাই করুন":"Check connection")
    :attention?(bn?"পর্যালোচনা করুন":"Review required")
    :c.stockDeferred?(bn?"স্টক আপডেট স্থগিত":"Stock refresh on hold")
    :stale?(bn?"দোকান সচল · ক্লাউড যাচাই করুন":"Store online · check cloud")
    :c.pending?(bn?"ক্লাউডে বাকি ":"Awaiting cloud ")+c.pending
    :c.store?(bn?"দোকান সচল":"Store online"):(bn?"ক্লাউড সচল":"Cloud online");
  if(compact)return <span className="text-xs">{message}</span>;
  return <section className="space-y-1 rounded-lg border p-3 text-sm" aria-live="polite">
    <strong>{message}</strong>
    <p>{pc} · {unsent} {bn?"পাঠানো বাকি":"unsent"} · {failedCount} {bn?"ত্রুটি":"failed"}</p>
    <p>{c?.store?store:cloud} · {checked?new Date(checked).toLocaleString():unknown}</p>
    {c?.store && c.pendingSales != null && <p>{bn?"অপেক্ষমাণ বিক্রয়":"Pending sales"} {c.pendingSales}</p>}
    {c?.store && <p>{cloud} · {c.sweep?new Date(c.sweep).toLocaleString():unknown} · {c.pending} {bn?"বাকি":"pending"} · {c.disputed} {bn?"বিতর্কিত":"disputed"}</p>}
    <p>{bn?"ব্রিজ":"Bridge"} · {c?.bridge?new Date(c.bridge).toLocaleString():unknown} · {bn?"প্রিন্টার":"Printer"} · {printer} · {bn?"সেন্সর":"Sensor"} · {unknown}</p>
    {c?.expires && <p>{bn?"স্থানীয় অনুমতির মেয়াদ":"Local access expires"} · {new Date(c.expires).toLocaleString()}</p>}
    <p>{warning||attention?(bn?"রসিদ রাখুন। একই লেনদেনের টাকা আবার নেবেন না।":"Keep the receipt. Do not collect again for an uncertain payment."):
      c?.store?(bn?"এখানে শুধু নগদ নিন।":"Use cash here. Credit and verified card payments require cloud checkout."):
      (bn?"পেমেন্টের আগে যাচাই করুন।":"Verify payment before issuing a receipt.")}</p>
  </section>;
}

type Approval={request_id:string;terminal_id:number;requester_id:number;name:string;reason:string;expires_at:string};
const bnLabel:Record<string,string>={
  hardware:"যন্ত্রপাতি যাচাই করুন",refund:"ফেরত",void:"বাতিল",collection:"বকেয়া আদায়",exchange:"বদল",expense_payment:"খরচ",expense_void:"খরচ বাতিল",
  stock:"মজুত",transfer:"স্থানান্তর",receiving:"পণ্য গ্রহণ",discrepancy:"গরমিল",supplier_return:"সরবরাহকারীকে ফেরত",
  pending:"বাকি",waiting:"অপেক্ষমাণ",sending:"পাঠানো হচ্ছে",needs_review:"যাচাই প্রয়োজন",unknown:"অজানা",reporting:"সংযুক্ত",
  stale:"পুরনো তথ্য",review:"যাচাই করুন","low disk":"ডিস্কে জায়গা কম",certificate:"সনদ নবায়ন করুন","backup overdue":"ব্যাকআপ বাকি"
};
type Review={health?:Health;activity:{event_id:string;kind:string;ref:number;origin:string|null;state:string|null;amount:string|null;quantity:string|null;
  variant:number|null;recorded_at:string;store_invoice:string|null;confirmed_invoice:string|null}[];
  receipts:{event_id:string|null;last_action:string|null;attempts:number;origin_uuid:string;store_invoice:string;currency:string;total:string;reason:string;created_at:string}[];
  cases?:ReviewCase[];shifts:Close[]};
type Fleet={location:number;generation:number;contact:string|null;state:string;
  summary:null|{build?:string|null;certificateExpires?:string|null;backupVerified?:string|null;freeMiB:number|null;pending:number;value:string;oldest:string|null;disputed:number;shifts:number;push:string|null;pull:string|null;
  counters:{version?:string|null;route?:string|null;queue?:string|null;id:number;paired:boolean;bridge:string|null;browser:string|null}[]}};
export function StoreOperations({location,locationId,terminal}:{location:string|null;locationId?:number|null;terminal:TerminalSummary|undefined}){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  const {hasPermission,roleSlug}=usePermissions();
  const reports=hasPermission("reports.sales.view");
  const manager=reports&&hasPermission("pos_terminal.manage");
  const [review,setReview]=useState<Review>();
  const [fleet,setFleet]=useState<Fleet[]>();
  const [alertsOnly,filterAlerts]=useState(false);
  const [error,setError]=useState(false);
  const [query,setQuery]=useState("");
  const [revision,refresh]=useState(0);
  const [search,setSearch]=useState("");
  const [result,setResult]=useState("");
  const [pending,setPending]=useState<Approval[]>([]);
  const [busy,setBusy]=useState(false);
  const canApprove=hasPermission("cash_drawer.open_without_sale")&&hasPermission("pos_terminal.manage");
  useEffect(()=>{
    if(!canApprove)return;
    const controller=new AbortController();
    setPending([]);
    void api.get<{data:Approval[]}>("/hardware/commands/approvals",{signal:controller.signal,timeout:6000})
      .then(({data})=>{if(!controller.signal.aborted)setPending(data.data);})
      .catch(()=>{if(!controller.signal.aborted)setResult(bn?"অনুমোদনের তালিকা পাওয়া যায়নি":"Approval list unavailable.");});
    return ()=>controller.abort();
  },[canApprove,location,revision,bn]);
  async function decide(url:string,body:object,question:string){
    if(busy||!window.confirm(question))return;
    setBusy(true);
    try{
      await api.post(url,body,{timeout:8000});
      setResult(bn?"সংরক্ষিত। অবস্থা যাচাই করুন।":"Recorded. Check status before continuing.");
    }catch{setResult(bn?"ইতিহাস যাচাই করুন। আবার টাকা নেবেন না।":url==="/sync/signoff"?"Check the shift variance, uploads, open requests and drawer exceptions. Reconnect for manager approval.":"Check history. Do not collect again.");}
    finally{setBusy(false);refresh(v=>v+1);}
  }
  const store=onStoreServer();
  const connection=useOfflineStore(s=>s.connection);
  const checkedAt=useOfflineStore(s=>s.checkedAt);
  const failed=useOfflineStore(s=>s.checkingFailed);
  useEffect(()=>{
    setReview(undefined);setFleet(undefined);
    if(!reports)return;
    const controller=new AbortController();
    const options={signal:controller.signal,timeout:6000};
    const read=async()=>{
      try{
        const {data}=await api.get<{data:Review}>("/sync/review",{...options,params:{search}});
        const branches=manager&&!store?(await api.get<{data:Fleet[]}>("/sync/fleet",options)).data.data:[];
        if(!controller.signal.aborted){setReview(data.data);setFleet(branches);setError(false);}
      }catch{if(!controller.signal.aborted){setError(true);setReview(undefined);setFleet(undefined);}}
    };
    void read();
    const timer=setInterval(()=>void read(),60000);
    return ()=>{controller.abort();clearInterval(timer);};
  },[manager,reports,store,location,revision,search]);
  async function exportSummary(){
    if(!window.confirm(bn?"শুধু ত্রুটি ও কমান্ডের সংখ্যা রপ্তানি করবেন?":"Export aggregate queue and command counts? This action is audited."))return;
    try{
      const {data}=await api.post("/sync/support",{consent:true});
      const url=URL.createObjectURL(new Blob([JSON.stringify(data.data,null,2)],{type:"application/json"}));
      const link=document.createElement("a");
      link.href=url;link.download="ezpos-support.json";link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch{setResult(bn?"রপ্তানি ব্যর্থ":"Support export unavailable.");}
  }
  return <section className="space-y-3 rounded-xl border p-4 text-sm">
    {store&&reports&&<StoreHealth info={review?.health} connection={connection??null} bn={!!bn}
      stale={failed||!checkedAt||Date.now()-checkedAt>45000||connection?.location!==locationId}/>}
    {(store||roleSlug==="owner")&&<StoreWork store={store} key={"work-"+location+"-"+store}/>}
    {hasPermission("pos_terminal.manage")&&hasPermission("sales.view")&&(store||hasPermission("sales.return"))&&
      <CashReturns key={String(location)+"-"+terminal?.id+"-"+store} store={store} terminal={terminal?.id}/>}
    {manager&&hasPermission("sales.view")&&locationId!=null&&<ManagerRecovery key={locationId+"-"+terminal?.id+"-"+store} location={String(locationId)} terminal={terminal?.id} bn={!!bn}/>}
    <h3 className="font-semibold">{bn?"কাউন্টার প্রস্তুতি":"Open this counter"}</h3>
    <ol className="list-decimal space-y-2 pl-5">
      <li>{store?(bn?"দোকান সার্ভার":"Store server"):(bn?"ক্লাউড":"Cloud")} · {location??"—"}</li>
      <li>{terminal?.name??(bn?"এই পিসি নিবন্ধন করুন":"Register this PC below")} {terminal && "#"+terminal.id}
        {" · "}{terminal?.paired?(bn?"ব্রিজ যুক্ত":"Bridge paired"):(bn?"ড্রয়ার যাচাই হয়নি":"Drawer unverified")}</li>
      <li><a href="/register" className="underline">{bn?"নগদ গুনে শিফট খুলুন":"Count the float and open the assigned register"}</a></li>
      <li>{bn?"নমুনা রসিদ প্রিন্ট করুন। ম্যানেজারের সামনে ড্রয়ার পরীক্ষা করুন।":"Print a sample in receipt settings. Verify the drawer with a manager present."}</li>
      <li><Button type="button" variant="outline" onClick={()=>void checkOfflineReady(connection)
        .then(()=>setResult(bn?"স্টোরেজ প্রস্তুত। পণ্যভিত্তিক সীমা প্রযোজ্য।":"Storage and catalog ready. Each item still needs an allowance."))
        .catch(()=>setResult(bn?"অফলাইনে বিক্রির আগে সংযোগ যাচাই করুন।":"Reconnect and check counter, catalog and storage before offline payment."))}>
        {bn?"অফলাইন প্রস্তুতি যাচাই":"Check offline readiness"}</Button></li>
    </ol>
    <CounterHealth/>
    {canApprove&&<div className="space-y-2">
      <Button type="button" variant="outline" onClick={()=>refresh(v=>v+1)}>{bn?"অনুমোদনের অনুরোধ দেখুন":"Refresh drawer approvals"}</Button>
      {pending.map(a=><div className="rounded border p-2" key={a.request_id}>
        <p>{a.name} #{a.terminal_id} · {bn?"কর্মী":"Staff"} #{a.requester_id} · {a.reason} · {new Date(a.expires_at).toLocaleTimeString()}</p>
        <Button type="button" disabled={busy} onClick={()=>void decide("/hardware/commands/approve",{requestId:a.request_id},
          bn?"এই অনুরোধে অনুমতি দেবেন? কর্মীকে আলাদাভাবে পাঠাতে হবে।":"Approve this request? The requester must send it separately.")}>{bn?"অনুমোদন":"Approve"}</Button>
      </div>)}
    </div>}
    {reports&&<details><summary className="cursor-pointer py-2 font-medium">{bn?"শিফট ও বাকি রসিদ":"Shift close and pending receipts"}</summary>
      <Button variant="outline" type="button" onClick={()=>refresh(revision+1)}>{bn?"আবার দেখুন":"Refresh"}</Button>
      {error&&<p role="alert">{bn?"তথ্য পাওয়া যায়নি।":"Status unavailable. Keep the close provisional."}</p>}
      {review&&<>
        <p>{bn?"নগদ এবং আপলোড আলাদাভাবে যাচাই করুন।":"Verify physical cash separately from upload status. Showing up to 100 unresolved receipts and 30 closes."}</p>
        <form onSubmit={e=>{e.preventDefault();setSearch(query.trim());}}>
          <input className="my-2 w-full rounded border p-2" maxLength={100} placeholder={bn?"রসিদ বা আইডি":"Invoice, sale UUID or reference"} aria-label={bn?"রসিদ খুঁজুন":"Search branch history"} value={query} onChange={e=>setQuery(e.target.value)}/>
          <Button type="submit" variant="outline">{bn?"খুঁজুন":"Search all records"}</Button>
          <Button type="button" variant="ghost" onClick={()=>{setQuery("");setSearch("");}}>{bn?"মুছুন":"Clear search"}</Button>
        </form>
        {review.cases?.map(item=><CaseReview key={item.id} item={item} postings={review.activity??[]} canResolve={manager&&!store}
          busy={busy} bn={!!bn} decide={decide}/>)}
        {review.receipts.map(r=><div key={r.origin_uuid} className="my-2 break-all border-b py-2">
          {r.store_invoice} · {r.currency} {r.total} · {bn?bnLabel[r.reason]??r.reason:r.reason} · {new Date(r.created_at).toLocaleString()} · {r.origin_uuid}
          {r.last_action==="escalate"&&<b> · {bn?"তদন্ত প্রয়োজন":"Escalated"}</b>}
          {manager&&store&&r.event_id&&r.reason==="needs_review"&&<div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy} variant="outline" onClick={()=>void decide("/sync/review",{event:r.event_id,request:crypto.randomUUID(),action:"escalate"},
              bn?"তদন্তের জন্য চিহ্নিত করবেন?":"Flag for investigation on this store server?")}>{bn?"তদন্ত":"Flag for review"}</Button>
            <Button type="button" disabled={busy} onClick={()=>void decide("/sync/review",{event:r.event_id,request:crypto.randomUUID(),action:"retry"},
              bn?"সমস্যা সমাধানের পর শুধু মূল রসিদটি আবার পাঠাবেন?":"Issue corrected? Resend the original receipt with its existing ID?")}>{bn?"আবার পাঠান":"Retry original upload"}</Button>
          </div>}
        </div>)}
        <h4 className="mt-3 font-semibold">{bn?"ক্লাউড লেনদেন · শুধু দেখুন":"Cloud activity · read only"}</h4>
        {review.activity?.map(a=><p className="break-words border-b py-2" key={a.event_id}>
          {bn?bnLabel[a.kind]??a.kind:a.kind.replaceAll("_"," ")} #{a.ref} · {a.state} · {new Date(a.recorded_at).toLocaleString()}
          {a.amount!=null&&<> · {bn?"পরিমাণ":"Amount"} {a.amount}</>}{a.quantity!=null&&<> · {bn?"সংখ্যা":"Qty"} {a.quantity}</>}
          {a.variant!=null&&<> · {bn?"ভ্যারিয়েন্ট":"Variant"} #{a.variant}</>}
          {a.origin&&<> · {a.store_invoice??(bn?"মূল রসিদ দেখুন":"Check original receipt")} → {a.confirmed_invoice??"—"} · {a.origin}</>}
        </p>)}
        {review.shifts.map(s=><Signoff key={s.event_id} shift={s} canSign={manager&&store} busy={busy} bn={!!bn} decide={decide}/>)}
      </>}
      {manager&&<Button type="button" variant="outline" onClick={()=>void exportSummary()}>{bn?"সহায়তার জন্য সারাংশ":"Export support summary"}</Button>}
    </details>}
    {!!fleet?.length&&<div className="flex flex-wrap justify-between gap-2 border-t pt-4">
      <h3 className="font-semibold">{bn?"শাখার অবস্থা":"Branch health"} · {fleet.length} · {fleet.filter(b=>b.state!=="reporting").length} {bn?"যাচাই বাকি":"need attention"}</h3>
      <label><input type="checkbox" checked={alertsOnly} onChange={e=>filterAlerts(e.target.checked)}/> {bn?"শুধু সমস্যা":"Only show alerts"}</label>
    </div>}
    {fleet?.filter(b=>!alertsOnly||b.state!=="reporting").map(b=><article className="rounded-lg border p-3" key={b.location}>
      <strong role="status">{bn?"শাখা":"Branch"} #{b.location} · {bn?bnLabel[b.state]??b.state:b.state} · {b.contact?new Date(b.contact).toLocaleString():"—"}</strong>
      {b.summary&&<><p>{bn?"সংস্করণ":"Release"} {b.summary.build??"—"} · {bn?"সনদের মেয়াদ":"TLS expiry"} {b.summary.certificateExpires??"—"} · {bn?"সর্বশেষ যাচাই করা ব্যাকআপ":"Last verified local backup"} {b.summary.backupVerified??(bn?"অজানা":"Unknown")}</p>
        <p>{bn?"সার্ভার প্রজন্ম":"Generation"} {b.generation} · {b.summary.freeMiB??"—"} MiB {bn?"খালি":"free"} · {b.summary.pending} {bn?"বাকি":"pending"} ({b.summary.value}) · {b.summary.disputed} {bn?"বিতর্কিত":"disputed"} · {b.summary.shifts} {bn?"শিফট রেকর্ড":"shift events"}</p>
        <p>{bn?"প্রাচীনতম":"Oldest"} {b.summary.oldest??"—"} · {bn?"পাঠানো":"Push"} {b.summary.push??"—"} · {bn?"প্রাপ্তি":"Pull"} {b.summary.pull??"—"}</p>
        {b.summary.counters.map(c=><p key={c.id}>#{c.id} · PC {c.browser??"—"} · {bn?"ব্রিজ":"Bridge"} {c.version??"—"} · {c.bridge??"—"} · {c.route??"—"} · {printerWarning(c.queue,!!bn)??c.queue??"—"}</p>)}</>}
    </article>)}
    <p role="status">{result}</p>
  </section>;
}
