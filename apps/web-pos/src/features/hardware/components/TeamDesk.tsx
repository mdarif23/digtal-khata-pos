import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import api from "@/api/axios";
import {Button} from "@/components/ui/button";
import type {FlexibleJob} from "./StoreAllowances";

const path="/sales/store-team";
type Staff={id:number;name:string;slug:string};
type Rule={id:string;actor:number;kind:string;target:number;valid_until:string;last_result:string;config:{amount:number;team:Policy}};
type Review={event:string;work_id:string;counter_id:number;shift_id:number;kind:string;
  instruction:Record<string,unknown>;name:string;label:string;target:number;currency:string;mine:boolean;accepted:null|boolean;expires_at:string};
export type Policy={employee:number;each:number;daily:number;threshold:number;repeat:boolean;renewDays:number};
const field="w-full max-w-xs rounded border bg-background px-2 py-1.5";
function useCopy(){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  return (en:string,bangla:string)=>bn?bangla:en;
}
export function TeamLimits({policy,set,repeatable}:{policy:Policy|undefined;set:(p:Policy|undefined)=>void;repeatable:boolean}){
  const t=useCopy();
  const [staff,assign]=useState<Staff[]>([]);
  const [error,fail]=useState(false);
  const enabled=!!policy;
  useEffect(()=>{
    if(!enabled)return;
    const c=new AbortController();
    api.get(path,{signal:c.signal,timeout:8000}).then(({data})=>{if(!c.signal.aborted){assign(data.data.staff);fail(false);}})
      .catch(()=>{if(!c.signal.aborted)fail(true);});
    return ()=>c.abort();
  },[enabled]);
  return <div className="space-y-2">
    <label><input type="checkbox" checked={enabled} onChange={e=>set(e.target.checked?
      {employee:0,each:0,daily:0,threshold:0,repeat:false,renewDays:0}:undefined)}/> {t("Use employee limits and approvals","কর্মীর সীমা ও অনুমোদন ব্যবহার করুন")}</label>
    {policy&&<div className="space-y-2 rounded border p-3">
      <p>{t("Select an employee with branch access and the required permissions. Enter currency for financial tasks or units for stock.",
        "শাখায় অনুমতিপ্রাপ্ত কর্মী নির্বাচন করুন। আর্থিক কাজের জন্য টাকা এবং মজুতের জন্য একক দিন।")}</p>
      {error&&<p role="alert">{t("Staff unavailable","কর্মীর তালিকা পাওয়া যায়নি")}</p>}
      <select className={field} aria-label={t("Employee","কর্মী")} value={policy.employee} onChange={e=>set({...policy,employee:Number(e.target.value)})}>
        <option value={0}>{t("Choose employee","কর্মী বাছুন")}</option>
        {staff.map(s=><option key={s.id} value={s.id}>{s.name} · {s.slug} · #{s.id}</option>)}
      </select>
      <div className="grid gap-2 sm:grid-cols-2">
        {([["each",t("Per transaction","প্রতি লেনদেন")],["daily",t("Daily limit","দৈনিক সীমা")],
          ["threshold",t("Approval required from","যে পরিমাণ থেকে অনুমোদন লাগবে")]] as const).map(([key,title])=>
          <label key={key}>{title}<input type="number" min="0.01" max="50000" step="0.01" className={field}
            value={policy[key]||""} onChange={e=>set({...policy,[key]:Number(e.target.value)})}/></label>)}
        <label>{t("Renew automatically","স্বয়ংক্রিয় নবায়ন")}<select className={field} value={policy.renewDays} onChange={e=>set({...policy,renewDays:Number(e.target.value)})}>
          <option value="0">{t("Off","বন্ধ")}</option>
          {[1,3,7].map(d=><option key={d} value={d}>{d} {t("days","দিন")}</option>)}
        </select></label>
      </div>
      {repeatable&&<label><input type="checkbox" checked={policy.repeat} onChange={e=>set({...policy,repeat:e.target.checked})}/> {t("Allow partial payments until exhausted","সীমা শেষ হওয়া পর্যন্ত আংশিক পরিশোধ")}</label>}
      <p>{t("Another authorized person must approve at the threshold. Renewal rechecks the same target after expiry. Stop the rule to end renewal.",
        "সীমায় পৌঁছালে অন্য অনুমোদিত ব্যক্তির অনুমতি লাগবে। মেয়াদ শেষে একই নথি যাচাই হবে। নবায়ন বন্ধ করতে নিয়ম বন্ধ করুন।")}</p>
    </div>}
  </div>;
}
type Props={store:boolean;jobs:FlexibleJob[];refresh:(message:string)=>void};
export function TeamDesk({store,jobs,refresh}:Props){
  const t=useCopy();
  const [open,show]=useState(false);
  const [version,reload]=useState(0);
  const [busy,wait]=useState(false);
  const [error,fail]=useState(false);
  const [ceiling,enter]=useState("");
  const [budget,showBudget]=useState<{ceiling:string;reserved:string}>();
  const [rules,list]=useState<Rule[]>([]);
  const [reviews,display]=useState<Review[]>([]);
  const [status,say]=useState("");
  useEffect(()=>{
    if(!open)return;
    const c=new AbortController();
    async function load(){
      try{
        const {data}=await api.get(path,{signal:c.signal,timeout:7000});
        if(c.signal.aborted)return;
        showBudget(data.data.budget);list(data.data.rules??[]);display(data.data.reviews??[]);fail(false);
      }catch{if(!c.signal.aborted)fail(true);}
    }
    void load();
    const timer=setInterval(load,10000);
    return ()=>{c.abort();clearInterval(timer);};
  },[open,version]);
  async function saveBudget(){
    if(!window.confirm(t("Change the branch limit for outstanding cash allocations?","শাখার বকেয়া বরাদ্দের সীমা বদলাবেন?")+" "+ceiling))return;
    wait(true);
    try{
      const {data}=await api.post(path,{action:"budget",ceiling:Number(ceiling),confirm:true},{timeout:10000});
      if(data.data?.ceiling!==Number(ceiling))throw Error();
      enter("");say(t("Limit saved.","সীমা সংরক্ষিত।"));
    }catch{say(t("Verify outstanding allocations before changing the limit.","সীমা বদলানোর আগে চলতি বরাদ্দ দেখুন।"));}
    finally{wait(false);reload(v=>v+1);}
  }
  async function decide(action:"approve"|"decline"|"stop",id:string,label:string){
    const prompt=action==="stop"?t("Stop future work? A disconnected store can only learn of this on reconnect.","কাজ বন্ধ করবেন? সংযোগ ফিরলে দোকান জানতে পারবে।"):
      action==="approve"?t("Approve these exact details once? No payment is posted yet.","এই তথ্য একবার অনুমোদন করবেন? এখনও টাকা নথিভুক্ত হবে না।"):
      t("Decline this request?","অনুরোধ বাতিল করবেন?");
    if(busy||!window.confirm(prompt+" "+label))return;
    wait(true);
    try{
      const {data}=await api.post(path,{id,action,confirm:true},{timeout:10000});
      if(data.data?.id!==id||data.data?.action!==action)throw Error();
      say(t("Decision recorded.","সিদ্ধান্ত নথিভুক্ত হয়েছে।"));
    }catch{say(t("Check status before retrying.","আবার চেষ্টা করার আগে অবস্থা দেখুন।"));}
    finally{wait(false);reload(v=>v+1);}
  }
  async function finish(r:Review,j:FlexibleJob){
    if(busy||!window.confirm(t("Record this approved transaction once at the original counter?","মূল কাউন্টারে একবার নথিভুক্ত করবেন?")+" "+r.label+
      " · "+String(r.instruction.amount??r.instruction.observed??r.instruction.quantity)))return;
    wait(true);
    try{
      const {data}=await api.post("/sales/store-work",{id:j.id,event:r.event,digest:j.digest,amount:j.terms.amount,
        action:"completed",confirm:true,instruction:r.instruction},{timeout:15000});
      const result=data?.data;
      if(result?.event!==r.event||result.id!==j.id||result.action!=="completed"||result.replay!==false)throw Error();
      refresh(t("Recorded once. Verify the handover.","একবার নথিভুক্ত হয়েছে। হস্তান্তর যাচাই করুন।")+" "+r.label+" · "+r.event);
    }catch{refresh(t("Stop. Check the original counter, approval and history before handling cash.",
      "থামুন। টাকা লেনদেনের আগে মূল কাউন্টার, অনুমোদন ও ইতিহাস দেখুন।"));}
    finally{wait(false);reload(v=>v+1);}
  }
  return <div className="space-y-2">
    <Button type="button" variant="outline" onClick={()=>show(!open)}>{store?t("Staff approvals","কর্মীর অনুমোদন"):t("Manage employee limits","কর্মীর সীমা পরিচালনা")}</Button>
    {open&&<fieldset disabled={busy||error} className="space-y-2">
      <p role="status">{error?t("Status unavailable","অবস্থা পাওয়া যায়নি"):status}</p>
      <Button type="button" variant="outline" onClick={()=>reload(v=>v+1)}>{t("Refresh status","অবস্থা হালনাগাদ")}</Button>
      {!store&&budget&&<div className="space-y-2 rounded border p-3">
        <p>{t("Reserved / branch ceiling","বরাদ্দ / শাখার সীমা")} {budget.reserved} / {budget.ceiling}</p>
        <label>{t("New ceiling","নতুন সীমা")}<input className={field} inputMode="decimal" value={ceiling} onChange={e=>enter(e.target.value)}/></label>
        <Button type="button" disabled={!/^\d+(\.\d{1,2})?$/.test(ceiling)||Number(ceiling)<=0||Number(ceiling)>50000||Number(ceiling)<Number(budget.reserved)}
          onClick={saveBudget}>{t("Save ceiling","সীমা সংরক্ষণ")}</Button>
      </div>}
      {!error&&!rules.length&&!reviews.length&&<p>{t("No active items","সক্রিয় কাজ নেই")}</p>}
      {rules.map(r=><article className="rounded border p-2" key={r.id}>
        <b>#{r.actor} · {r.kind} #{r.target} · {r.last_result}</b>
        <p>{r.config.amount} · {t("Daily","দৈনিক")} {r.config.team.daily} · {new Date(r.valid_until).toLocaleString()}</p>
        <Button type="button" variant="outline" onClick={()=>decide("stop",r.id,r.kind+" #"+r.target)}>{t("Stop allocation","বরাদ্দ বন্ধ")}</Button>
      </article>)}
      {reviews.map(r=>{
        const j=jobs.find(x=>x.id===r.work_id&&!x.action);
        const i=r.instruction;
        const lines=i.lines as {variant:number;cost:number;quantity:number;received:number;batch?:string;serials?:string[];manufactured?:string;expiry?:string}[]|undefined;
        return <article key={r.event} className="space-y-2 rounded border p-3">
          <b>{r.name} · {r.kind} · {r.label} #{r.target}</b>
          <p>{t("Counter / shift","কাউন্টার / শিফট")} {r.counter_id} / {r.shift_id} · {t("Until","মেয়াদ")} {new Date(r.expires_at).toLocaleTimeString()}</p>
          <p>{[i.title,i.payee,i.reason,i.amount!=null&&!lines?String(i.amount)+" "+r.currency:null,
            i.expected!=null?String(i.expected)+" → "+i.observed:null,i.variant?"#"+i.variant+" × "+i.quantity:null,i.batch,
            Array.isArray(i.serials)?i.serials.join(", "):null].filter(Boolean).join(" · ")}</p>
          {i.recount!=null&&<p>{t("Recount","পুনর্গণনা")} {String(i.recount)}</p>}
          {lines&&<p>{t("Order total","ক্রয়মূল্য")} {(lines.reduce((n,x)=>n+Math.round(x.cost*100)*x.quantity,0)/100).toFixed(2)} {r.currency}
            {" · "}{t("Cash payment","নগদ পরিশোধ")} {String(i.amount)} {r.currency}</p>}
          {lines?.map(x=><p key={x.variant}>#{x.variant} · {x.quantity} × {x.cost} · {t("Received","প্রাপ্ত")} {x.received} {x.batch} {x.serials?.join(", ")}
            {x.manufactured&&" · "+t("Made","উৎপাদন")+" "+x.manufactured}
            {x.expiry&&" · "+t("Expiry","মেয়াদ শেষ")+" "+x.expiry}</p>)}
          {typeof i.photo==="string"&&<img className="max-h-56" alt="Receipt" src={"data:image/jpeg;base64,"+i.photo}/>}
          {r.mine?r.accepted===null?<p>{t("Awaiting independent approval","অনুমোদনের অপেক্ষায়")}</p>:!r.accepted?<p>{t("Declined","বাতিল")}</p>:
            <Button type="button" disabled={!j||Date.parse(r.expires_at)<=Date.now()} onClick={()=>j&&finish(r,j)}>{t("Finalize approved work","অনুমোদিত কাজ শেষ করুন")}</Button>:
            <div className="flex gap-2"><Button type="button" onClick={()=>decide("approve",r.event,r.label)}>{t("Approve once","একবার অনুমোদন")}</Button>
              <Button type="button" variant="outline" onClick={()=>decide("decline",r.event,r.label)}>{t("Decline","বাতিল")}</Button></div>}
        </article>;
      })}
    </fieldset>}
  </div>;
}

type Movement={event:string;amount:string;opening:string|null;recorded_at:string;confirmed_at:string|null;needs_review:boolean};
export function StoreStatement({job,store}:{job:FlexibleJob;store:boolean}){
  const t=useCopy();
  const [rows,list]=useState<Movement[]>();
  const [failed,fail]=useState(false);
  async function read(){
    list(undefined);
    try{
      const {data}=await api.get("/sales/store-work",{params:{statement:job.id},timeout:8000});
      if(!Array.isArray(data.data))throw Error();
      list(data.data);fail(false);
    }catch{fail(true);}
  }
  return <div className="space-y-1">
    <button type="button" className="underline" onClick={()=>rows?list(undefined):read()}>{t("Invoice payment history","চালানের পরিশোধের ইতিহাস")}</button>
    {failed&&<p role="alert">{t("History unavailable","ইতিহাস পাওয়া যায়নি")}</p>}
    {rows&&<><p>{t("This operator’s store payments only","শুধু এই কর্মীর দোকানের লেনদেন")} · {job.terms.currency}</p>
      {!rows.length&&<p>{t("No payments recorded","কোনো পরিশোধ নেই")}</p>}
      <ol>{rows.map(r=><li key={r.event} className="break-words border-t py-2">
        {new Date(r.recorded_at).toLocaleString()} · <b>{r.amount}</b>
        {r.opening!=null&&" · "+t("Remaining","বাকি")+" "+(Number(r.opening)-Number(r.amount)).toFixed(2)}
        {" · "}{!store||r.confirmed_at?t("Confirmed","নিশ্চিত"):r.needs_review?t("Review","যাচাই"):t("Pending","অপেক্ষায়")}
        <div>{r.event}</div>
      </li>)}</ol></>}
  </div>;
}
