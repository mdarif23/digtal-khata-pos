import {useState} from "react";
import {useTranslation} from "react-i18next";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import api from "@/api/axios";

const labels: Record<string,[string,string]>={
  refund:["Refund","ফেরত"],exchange:["Exchange","বদল"],void:["Void","বাতিল"],collection:["Collection","বকেয়া আদায়"],
  wrong_item:["Wrong item","ভুল পণ্য"],damaged:["Damaged","ক্ষতিগ্রস্ত"],customer_request:["Customer request","গ্রাহকের অনুরোধ"],
  payment_check:["Verify payment","পেমেন্ট যাচাই"],declined:["Declined","প্রত্যাখ্যাত"],duplicate:["Duplicate","অনুলিপি"],
  linked:["Linked to posting","লেনদেনের সাথে যুক্ত"]
};
const label=(value:string,bn:boolean)=>labels[value]?.[bn?1:0]??value;
const options=(items:string[],bn:boolean)=>items.map(x=><option key={x} value={x}>{label(x,bn)}</option>);
export function CaseIntake({origin}:{origin:string}){
  const bn=!!useTranslation().i18n.language?.startsWith("bn");
  const [id,setId]=useState("");
  const [saved,setSaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [failure,setFailure]=useState(false);
  return <details>
    <summary className="cursor-pointer py-2">{bn?"সংশোধনের অনুরোধ":"Request a correction"}</summary>
    {saved?<p role="status">{bn?"অনুরোধ সংরক্ষিত। টাকা নেবেন বা দেবেন না।":"Request saved. Do not collect or pay out cash."} {id}</p>:
    <form className="flex flex-wrap items-end gap-3 py-2" onSubmit={async e=>{
      e.preventDefault();
      if(busy)return;
      const fields=new FormData(e.currentTarget);
      const key=id||crypto.randomUUID();
      setBusy(true);setFailure(false);setId(key);
      try{
        await api.post("/sync/cases",{id:key,origin,kind:fields.get("kind"),reason:fields.get("reason")},{timeout:8000});
        setSaved(true);
      }catch{setFailure(true);}finally{setBusy(false);}
    }}>
      <p className="w-full">{bn?"শুধু যাচাইয়ের জন্য। টাকা বা মজুত পরিবর্তন হবে না।":"For manager review only. This leaves payments and inventory unchanged."}</p>
      <label>{bn?"ধরন":"Correction"}<select name="kind" className="block rounded border bg-background p-2" disabled={busy}
        onChange={()=>setId("")}>{options(["refund","exchange","void","collection"],bn)}</select></label>
      <label>{bn?"কারণ":"Reason"}<select name="reason" className="block rounded border bg-background p-2" disabled={busy}
        onChange={()=>setId("")}>{options(["customer_request","wrong_item","damaged","payment_check"],bn)}</select></label>
      <Button type="submit" disabled={busy}>{bn?"অনুরোধ সংরক্ষণ":"Save request"}</Button>
      {failure&&<p role="alert">{bn?"অনুরোধের তালিকা দেখুন। টাকা লেনদেন করবেন না।":"Check the request list before retrying. No payment should be made."} {id}</p>}
    </form>}
  </details>;
}

type Action={bn:boolean;busy:boolean;decide:(url:string,body:object,question:string)=>Promise<void>};
export type ReviewCase={id:string;origin:string;kind:string;reason:string;store_invoice:string|null;confirmed_invoice:string|null;
  delivered:boolean;outcome:string|null;actor:number|null;currency:string;total:string;activity:string|null;created_at:string};
type Posting={event_id:string;kind:string;origin:string|null;ref:number;state:string|null;amount:string|null};
export function CaseReview({item,postings,canResolve,bn,busy,decide}:Action&{item:ReviewCase;postings:Posting[];canResolve:boolean}){
  const choices=postings.filter(p=>p.origin===item.origin&&p.kind===item.kind&&p.state!=="reversed");
  return <article className="space-y-2 break-words rounded-md border p-3 my-2">
    <strong>{label(item.kind,bn)} · {item.store_invoice} → {item.confirmed_invoice??"—"}</strong>
    <p>{label(item.reason,bn)} · {new Date(item.created_at).toLocaleString()} · {bn?"মূল মোট":"Original total"} {item.currency} {item.total}</p>
    <p>{bn?"অনুরোধ":"Request"} {item.id} · {item.outcome?label(item.outcome,bn):item.delivered?(bn?"যাচাই প্রয়োজন":"Awaiting review"):(bn?"আপলোড বাকি":"Waiting for upload")}</p>
    {item.activity&&<p>{bn?"লেনদেন":"Posting"} {item.activity} · #{item.actor}</p>}
    {!item.outcome&&canResolve&&<form className="flex flex-wrap gap-2" onSubmit={e=>{
      e.preventDefault();
      const selected=String(new FormData(e.currentTarget).get("decision")??"");
      const linked=choices.some(p=>p.event_id===selected);
      if(!linked&&!["declined","duplicate"].includes(selected))return;
      void decide("/sync/cases/resolve",{id:item.id,outcome:linked?"linked":selected,activity:linked?selected:null},
        bn?"যাচাই শেষে সিদ্ধান্ত স্থায়ীভাবে সংরক্ষণ করবেন?":"Record this decision permanently? No payment will be sent.");
    }}>
      <p>{bn?"মূল রসিদ যাচাই করুন। প্রয়োজন হলে আগে বিক্রয় থেকে সংশোধন করুন।":"Verify the original in Sales. Complete any approved correction there first. Search this invoice to see its postings."}</p>
      <select name="decision" aria-label={bn?"সিদ্ধান্ত":"Decision"} required defaultValue="" disabled={busy} className="w-full rounded border bg-background p-2">
        <option value="" disabled>{bn?"বেছে নিন":"Choose a decision"}</option>
        {choices.map(p=><option key={p.event_id} value={p.event_id}>{label(p.kind,bn)} #{p.ref} · {p.amount??"—"} · {p.state}</option>)}
        {options(["duplicate","declined"],bn)}
      </select>
      <Button disabled={busy} type="submit">{bn?"সিদ্ধান্ত সংরক্ষণ":"Record decision"}</Button>
    </form>}
  </article>;
}

export type Close={event_id:string;generation:number;session_id:number;register_id:number;expected:string;counted:string;
  variance:string;delivered:boolean;signed_by:number|null;sign_pending:boolean;explanation:string|null};
export function Signoff({shift:s,canSign,bn,busy,decide}:Action&{shift:Close;canSign:boolean}){
  return <article className="space-y-2 border-b py-3">
    <p>#{s.register_id}/{s.session_id} · {bn?"প্রত্যাশিত / গণনা / পার্থক্য":"Expected / counted / variance"} {s.expected} / {s.counted} / {s.variance} · {s.delivered?(bn?"পৌঁছেছে":"Delivered"):(bn?"বাকি":"Pending")}</p>
    {s.signed_by?<p>{bn?"অনুমোদিত":"Signed by"} #{s.signed_by} · {s.explanation} {s.sign_pending&&(bn?"আপলোড বাকি":"Upload pending")}</p>:<>
      <strong>{bn?"সাময়িকভাবে বন্ধ":"Provisional close"}</strong>
      {canSign&&s.delivered&&<form className="space-y-2" onSubmit={e=>{
        e.preventDefault();
        const fields=new FormData(e.currentTarget);
        void decide("/sync/signoff",{close:s.event_id,browsersChecked:fields.has("checked"),explanation:String(fields.get("explanation")).trim()},
          bn?"নগদ ও রসিদ মিলে গেছে? অনুমোদন স্থায়ী।":"Confirm the count and reconciliation? Sign-off is permanent.");
      }}>
        <label className="block"><input type="checkbox" name="checked" required disabled={busy}/> {bn?"সব কাউন্টারের রসিদ ও নগদ যাচাই করেছি":"I checked every browser queue and reconciled the cash count."}</label>
        <label className="block">{bn?"পার্থক্যের কারণ (ব্যক্তিগত তথ্য দেবেন না)":"Variance explanation (omit personal details)"}
          <Input name="explanation" minLength={8} maxLength={250} required={Number(s.variance)!==0} disabled={busy}/></label>
        <Button type="submit" disabled={busy}>{bn?"শিফট অনুমোদন":"Sign off shift"}</Button>
      </form>}
    </>}
  </article>;
}
