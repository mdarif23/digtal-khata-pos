import {TeamDesk,StoreStatement} from "./TeamDesk";
import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import api from "@/api/axios";
import {Button} from "@/components/ui/button";

import {ExecuteAllowance,IssueAllowance,StoreVoucher,type FlexibleJob} from "./StoreAllowances";

const path="/sales/store-work";
const actions={
  spend:["New cash expense","নতুন নগদ খরচ","",""],
  order:["New purchase","নতুন ক্রয়","",""],
  count:["Count assigned stock","বরাদ্দ পণ্য গুনুন","",""],
  dispatch:["Request a transfer","স্থানান্তরের অনুরোধ","",""],
  collection:["Collect customer due","ক্রেতার বাকি আদায়","Sale ID","বিক্রয় আইডি"],
  expense:["Pay expense","খরচ পরিশোধ","Expense ID","খরচ আইডি"],
  supplier:["Pay supplier","সরবরাহকারীকে পরিশোধ","Purchase ID","ক্রয় আইডি"],
  purchase:["Receive purchase","ক্রয় গ্রহণ","Purchase ID","ক্রয় আইডি"],
  transfer:["Receive transfer","স্থানান্তর গ্রহণ","Transfer ID","স্থানান্তর আইডি"],
  damage:["Remove damaged stock","ক্ষতিগ্রস্ত পণ্য বাদ দিন","Variant ID","ভ্যারিয়েন্ট আইডি"],
} as const;
type Kind=keyof typeof actions;
type Job=FlexibleJob & {kind:Kind;target:number;id:string;digest:string;expires_at:string;
  terms:{amount:number;label:string;variant:number|null;currency:string};event:string|null;recorded_at:string|null;
  action:"completed"|"released"|null;needs_review:boolean|null;confirmed_at:string|null;remote_posting:number|null;
  shift_id:number|null;counter_id:number|null};
const money=(kind:Kind)=>["collection","supplier","expense","spend","order"].includes(kind);
const amountOK=(n:string,kind:Kind)=>Number(n)>0&&Number(n)<=50000&&
  (money(kind)?/^\d+(\.\d{1,2})?$/:/^\d+$/).test(n);

export function StoreWork({store,area}:{store:boolean;area?:string}){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  const t=(en:string,local:string)=>bn?local:en;
  const name=(k:Kind)=>actions[k][bn?1:0];
  const [search,filter]=useState("");
  const [open,show]=useState(!!area);
  const [shipment,manifest]=useState("");
  const [version,reload]=useState(0);
  const [busy,wait]=useState(false);
  const [status,say]=useState("");
  const [jobs,list]=useState<Job[]>();
  const [error,fail]=useState(false);
  const [kind,choose]=useState<Kind>("collection");
  const [target,identify]=useState("");
  const [amount,enter]=useState("");
  const [key,select]=useState("");
  const field="w-full max-w-xs rounded border bg-background p-2";
  const question=(k:Kind)=>money(k)?k==="collection"?t("Receive cash once","একবার নগদ নিন"):t("Pay cash once","একবার নগদ দিন"):
    k==="damage"?t("Set damaged units aside","ক্ষতিগ্রস্ত পণ্য আলাদা রাখুন"):
      t("Count goods and hold separately until confirmed","পণ্য গুনে নিশ্চিত হওয়া পর্যন্ত আলাদা রাখুন");
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    async function refresh(){
      try{
        const {data}=await api.get<{data:{store:boolean;rows:Job[]}}>(path,{signal:controller.signal,timeout:7000});
        if(controller.signal.aborted)return;
        if(data.data.store!==store||!Array.isArray(data.data.rows))throw Error();
        list(data.data.rows);fail(false);
      }catch{if(!controller.signal.aborted){list(undefined);fail(true);}}
    }
    void refresh();
    const timer=setInterval(refresh,20000);
    return ()=>{controller.abort();clearInterval(timer);};
  },[open,store,version]);
  async function submit(action:"issue"|"completed"|"released"|"retry",job?:Job){
    if(!jobs||error||busy)return;
    const prompt=action==="issue"?t("Reserve this document for 8 hours? Other payments or edits may be blocked until sync.",
      "৮ ঘণ্টার জন্য নির্ধারণ করবেন? সিঙ্ক পর্যন্ত অন্য পরিশোধ বা পরিবর্তন বন্ধ থাকতে পারে।"):
      action==="completed"?question(job!.kind):action==="released"?t("Release unused work without moving cash or goods?",
      "টাকা বা পণ্য না সরিয়ে কাজটি মুক্ত করবেন?"):t("Retry upload only?","শুধু আবার পাঠাবেন?");
    if(!window.confirm((job?.terms.manifest?.direction==="out"?t("Verify all approved quantities for dispatch.","প্রেরণের জন্য সব অনুমোদিত পরিমাণ যাচাই করুন।"):prompt)+" · "+name(job?.kind??kind)+" #"+(job?.target??target)+" · "+(job?.terms.amount??amount)))return;
    wait(true);say("");
    try{
      const event=crypto.randomUUID();
      const body=job?{action,event,id:job.id,amount:job.terms.amount,digest:job.digest,confirm:true}:
        {id:event,kind,target:Number(target),amount:Number(amount),confirm:true,...(kind==="transfer"&&shipment&&{shipment})};
      const {data}=await api.post(path,body,{timeout:15000});
      const r=data?.data;
      if(!r||r.id!==body.id||(action!=="issue"&&r.action!==action)||
        (action==="completed"&&(r.event!==event||r.replay!==false)))throw Error();
      say(action==="completed"?t("Recorded. Complete the handover once.","নথিভুক্ত হয়েছে। একবার হস্তান্তর করুন।")+
        " "+name(job!.kind)+" #"+job!.target+" · "+job!.terms.amount+" · "+event:
        t("Request saved. Verify the status.","সংরক্ষিত হয়েছে। অবস্থা যাচাই করুন।"));
    }catch{
      say(store?t("Stop. Verify the original record and physical count. Do not repeat the handover.",
        "থামুন। মূল নথি ও পরিমাণ যাচাই করুন। দ্বিতীয়বার হস্তান্তর করবেন না।"):
        t("Check the document, branch, policy and existing reservations before retrying.",
          "আবার চেষ্টা করার আগে নথি, শাখা, নীতি ও আগের কাজ যাচাই করুন।"));
    }finally{select("");identify("");enter("");list(undefined);reload(v=>v+1);wait(false);}
  }
  const visible=jobs?.filter(j=>!area||area==="all"||area.split(",").includes(j.kind));
  return <details open={open} className="space-y-3 rounded-lg border p-3 text-sm" onToggle={e=>show(e.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">{t("Reserved store work","দোকানের নির্ধারিত কাজ")}</summary>
    <p>{store?t("Use the paired counter and your open shift. Count before confirming. Incoming units must stay separate until cloud confirmation.",
      "নিজের কাউন্টার ও চলতি শিফট ব্যবহার করুন। নিশ্চিত করার আগে গুনুন। ক্লাউড নিশ্চিত করা পর্যন্ত প্রাপ্ত পণ্য আলাদা রাখুন।"):
      t("Use limits for employee tasks and repeat payments. Reserve fixed work below for the owner. For a shipment enter the sum of all approved or shipped units.",
        "কর্মী ও একাধিক কিস্তির জন্য সীমা দিন। মালিকের নির্দিষ্ট কাজ নিচে বরাদ্দ করুন। চালানের সব এককের মোট পরিমাণ দিন।")}</p>
    <p role="status" className="break-words font-semibold">{status}</p>
    {error&&<p role="alert">{t("History unavailable. Pause work.","ইতিহাস পাওয়া যায়নি। কাজ বন্ধ রাখুন।")}</p>}
    <Button type="button" variant="outline" disabled={busy} onClick={()=>reload(v=>v+1)}>{t("Refresh work","কাজ হালনাগাদ")}</Button>
    {open&&<TeamDesk store={store} jobs={jobs??[]} refresh={message=>{say(message);select("");reload(v=>v+1);}}/>}
    {!store&&<IssueAllowance refresh={()=>reload(v=>v+1)}/>}
    {jobs&&<fieldset disabled={busy} className="space-y-3">
      {!store&&<div className="flex flex-wrap items-end gap-2">
        <select className={field} aria-label={t("Work type","কাজের ধরন")} value={kind} onChange={e=>{choose(e.target.value as Kind);enter("");identify("");}}>
          {(Object.keys(actions) as Kind[]).filter(k=>!["spend","order","count","dispatch"].includes(k)).map(k=><option key={k} value={k}>{name(k)}</option>)}
        </select>
        {kind==="transfer"&&<select className={field} value={shipment} aria-label={t("Shipment","চালান")} onChange={e=>manifest(e.target.value)}>
          <option value="">{t("Single inbound line","একটি প্রাপ্ত লাইন")}</option>
          <option value="in">{t("Receive shipped lines","প্রেরিত পণ্য গ্রহণ")}</option>
          <option value="out">{t("Dispatch approved lines","অনুমোদিত পণ্য প্রেরণ")}</option>
        </select>}
        <label>{actions[kind][bn?3:2]}<input className={field} value={target} inputMode="numeric" onChange={e=>identify(e.target.value)}/></label>
        <label>{money(kind)?t("Cash amount","নগদ টাকা"):t("Base units","মূল একক")}<input className={field} value={amount} inputMode="decimal" onChange={e=>enter(e.target.value)}/></label>
        <Button type="button" disabled={!/^[1-9]\d*$/.test(target)||!amountOK(amount,kind)} onClick={()=>submit("issue")}>{t("Reserve for store","দোকানের জন্য নির্ধারণ")}</Button>
      </div>}
      {!visible?.length&&<p>{t("No reserved work.","নির্ধারিত কাজ নেই।")}</p>}
      {jobs.length>0&&<input className={field} placeholder={t("Find invoice, customer or supplier","চালান, ক্রেতা বা সরবরাহকারী খুঁজুন")} value={search} onChange={e=>filter(e.target.value)}/>}
      <ul className="max-h-[70vh] space-y-2 overflow-auto">{visible?.filter(j=>(j.terms.label+" "+j.target).toLowerCase().includes(search.trim().toLowerCase())).map(j=><li key={j.id} className="space-y-2 rounded border p-3">
        <strong>{j.terms.manifest?.direction==="out"?t("Dispatch transfer","পণ্য প্রেরণ"):name(j.kind)} #{j.target} · {j.terms.label}</strong>
        <p>{j.terms.allowance?t("Limit ","সীমা "):""}{j.terms.amount} {money(j.kind)?j.terms.currency:t("units","একক")} {j.terms.variant?" · #"+j.terms.variant:""}</p>
        {(j.kind==="collection"||j.kind==="supplier")&&<StoreStatement job={j} store={store}/>}
        {j.terms.team&&<p>{t("Employee","কর্মী")} #{j.terms.team.employee} · {t("Per transaction","প্রতি লেনদেন")} {j.terms.team.each} ·
          {t(" Approval from "," অনুমোদন প্রয়োজন ")}{j.terms.team.threshold}
          {!j.action&&j.terms.amount<j.terms.team.each&&<b> · {t("Low allocation","বরাদ্দ কম")}</b>}</p>}
        {!j.action&&Date.parse(j.expires_at)-Date.now()<1800000&&<p role="alert">{Date.parse(j.expires_at)<=Date.now()?t("Expired","মেয়াদ শেষ"):t("Less than 30 minutes left","৩০ মিনিটের কম বাকি")}</p>}
        {j.terms.manifest?.lines.map(line=><p key={line.variant}>#{line.variant} × {line.quantity}</p>)}
        {j.action?<div className="break-words"><p>{j.action==="released"?t("Released unused","কাজ মুক্ত হয়েছে"):
          t("Recorded. Do not repeat.","নথিভুক্ত। পুনরাবৃত্তি করবেন না।")} · {j.needs_review?t("Review required","যাচাই প্রয়োজন"):
            j.confirmed_at||!store?t("Confirmed","নিশ্চিত"):t("Awaiting cloud","ক্লাউডের অপেক্ষায়")}</p>
          <p>{j.event} · {j.recorded_at&&new Date(j.recorded_at).toLocaleString()}</p>
          {j.instruction&&<StoreVoucher job={j} store={store}/>}
          {store&&j.needs_review&&<Button type="button" onClick={()=>submit("retry",j)}>{t("Retry upload only","শুধু আবার পাঠান")}</Button>}</div>:
          <div className="flex flex-wrap items-center gap-2">
            <span>{t("Until","মেয়াদ")} {new Date(j.expires_at).toLocaleString()}</span>
            {store&&(key!==j.id?<Button type="button" onClick={()=>{enter("");select(j.id);say("");}}>{t("Verify work","কাজ যাচাই")}</Button>:<>
              {j.terms.allowance?<ExecuteAllowance job={j} refresh={message=>{say(message);select("");reload(v=>v+1);}}/>:<>
              <input className={field} aria-label={t("Confirm amount or quantity","পরিমাণ নিশ্চিত করুন")} placeholder={t("Re-enter amount or quantity","পরিমাণ আবার লিখুন")} inputMode="decimal" value={amount} onChange={e=>enter(e.target.value)}/>
              <Button type="button" disabled={Date.parse(j.expires_at)<=Date.now()||!amountOK(amount,j.kind)||Number(amount)!==j.terms.amount} onClick={()=>submit("completed",j)}>{j.terms.manifest?.direction==="out"?t("Record approved dispatch","অনুমোদিত প্রেরণ লিখুন"):question(j.kind)}</Button></>}
              <Button type="button" variant="outline" onClick={()=>submit("released",j)}>{t("Release unused","কাজ মুক্ত করুন")}</Button>
            </>)}
          </div>}
      </li>)}</ul>
    </fieldset>}
  </details>;
}
