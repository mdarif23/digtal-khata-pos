import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import api from "@/api/axios";
import {Button} from "@/components/ui/button";

type Hold={void_sale?:number|null;payout?:string|null;replacement?:string|null;detail?:{line:number;quantity:number}|null;
  lines?:{variant:number;quantity:number;total:number}[];origin:string;counter_id:number;shift_id:number;amount:string;store_invoice:string;currency:string;
  reason:string|null;refund_id:number|null;needs_review:boolean|null;confirmed_at:string|null;valid_until:string};
type Status={store:boolean;grant:{corrections?:boolean;currency:string;remaining:string;valid_until:string}|null;holds:Hold[]};
const path="/sales/cash-authority";
const exact=(amount:string)=>/^\d+(\.\d{1,2})?$/.test(amount)&&Number(amount)>0&&Number(amount)<=50000;

export function CashReturns({store,terminal}:{store:boolean;terminal:number|undefined}){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  const t=(en:string,local:string)=>bn?local:en;
  const [open,show]=useState(false);
  const [status,update]=useState<Status>();
  const [version,refresh]=useState(0);
  const [amount,enter]=useState("");
  const [origin,choose]=useState("");
  const [corrections,enable]=useState(false);
  const [mode,changeMode]=useState("return");
  const [line,pick]=useState(1);
  const [quantity,count]=useState("");
  const [replacement,link]=useState("");
  const [reason,select]=useState("");
  const [busy,wait]=useState(false);
  const [error,fail]=useState(false);
  const [message,say]=useState("");
  const [lookup,search]=useState("");
  const [filter,apply]=useState("");
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    async function load(){
      try{
        const response=await api.get<{data:Status}>(path,{signal:controller.signal,timeout:7000,params:filter?{origin:filter}:{}});
        if(controller.signal.aborted)return;
        const data=response.data.data;
        if(data.store!==store||!Array.isArray(data.holds))throw Error();
        update(data);
        fail(false);
      }catch{if(!controller.signal.aborted){update(undefined);fail(true);}}
    }
    void load();
    const timer=setInterval(load,20000);
    return ()=>{clearInterval(timer);controller.abort();};
  },[store,version,open,filter]);
  const current=status?.holds.find(row=>row.origin===origin&&!row.reason);
  const grant=status?.grant;
  const active=grant&&Date.parse(grant.valid_until)>Date.now();
  const selected=current?.lines?.[line-1];
  const base=current?.lines?.reduce((sum,v)=>sum+Number(v.total),0)??0;
  const round=(v:number)=>Math.round((v+Number.EPSILON)*100)/100;
  const partial=current&&selected&&base&&/^\d+(\.\d{1,3})?$/.test(quantity)&&Number(quantity)<=selected.quantity?
    round(round(Number(current.amount)*Number(selected.total)/base)*Number(quantity)/selected.quantity):0;
  const choices=status?.holds.filter(r=>!r.reason&&r.origin!==origin&&r.counter_id===terminal&&
    r.shift_id===current?.shift_id&&Number(r.amount)===Number(current.amount))??[];
  const voiding=mode==="void";
  const matches=current&&current.counter_id===terminal&&exact(amount)&&Number(amount)===Number(current.amount);
  const valid=current&&current.counter_id===terminal&&exact(amount)&&(mode==="partial"?
    partial>0&&partial<Number(current.amount)&&Number(amount)===partial:matches)&&
    (mode!=="exchange" || choices.some(r=>r.origin===replacement));
  const eligible=valid&&active&&Number(grant.remaining)>=Number(amount)&&Date.parse(current.valid_until)>Date.now();
  function reset(){enter("");choose("");select("");changeMode("return");count("");pick(1);link("");}
  async function submit(kind:"grant"|"return"|"release"|"retry",row?:Hold){
    if(busy||!status||error)return;
    const question=kind==="grant"?t("Reserve my eligible cash receipts at this store for eight hours? Limit ","আট ঘণ্টার জন্য আমার উপযুক্ত নগদ রসিদ এই দোকানে সংরক্ষণ করবেন? সীমা ")+amount:
      kind==="return"&&voiding?t("Cancel this entire sale? Confirm this receipt was actually paid in cash and all goods are present and fit for resale. Refund once after recording. ","বিক্রয় বাতিল করবেন? এই রসিদে নগদ পেয়েছেন এবং সব পণ্য উপস্থিত ও বিক্রির উপযুক্ত কি না যাচাই করুন। নথিভুক্ত হলে একবার টাকা ফেরত দিন। ")+row?.store_invoice+" · "+amount:
      kind==="return"&&mode==="partial"?t("Return only the selected units for inspection. Cash payout ","নির্বাচিত পণ্য পরীক্ষার জন্য ফেরত নিন। নগদ ফেরত ")+amount+" · "+row?.store_invoice:
      kind==="return"&&mode==="exchange"?t("Verify the replacement was paid separately. Return cash once for the original receipt. ","নতুন রসিদে টাকা পেয়েছেন কিনা যাচাই করুন। মূল রসিদে একবার নগদ ফেরত দিন। ")+row?.store_invoice+" · "+amount:
      kind==="return"?t("Confirm all items received for inspection. Record one cash payout for ","সব পণ্য পরীক্ষার জন্য গ্রহণ করেছেন? একবার নগদ ফেরত নথিভুক্ত করুন ")+row?.store_invoice+" · "+amount+" "+row?.currency:
      kind==="release"?t("Release this receipt to the cloud without a payout? ","টাকা না দিয়ে রসিদটি ক্লাউডে ফেরত দেবেন? ")+row?.store_invoice:
      t("Retry delivery only? No drawer action.","শুধু আবার পাঠাবেন? ড্রয়ারে পরিবর্তন হবে না।");
    if(!window.confirm(question))return;
    wait(true);say("");
    try{
      const body=kind==="grant"?{id:crypto.randomUUID(),ceiling:Number(amount),confirm:true,corrections}:
        kind==="retry"?{origin:row!.origin}:
        {origin:row!.origin,event:crypto.randomUUID(),amount:Number(amount),reason:kind==="release"?"released":reason,confirm:true,
          ...(kind==="return"&&mode==="partial"?{detail:{line,quantity:Number(quantity)}}:{}),
          ...(kind==="return"&&mode==="exchange"?{replacement}:{})};
      const {data}=await api.post(kind==="grant"?path:"/sales/cash-"+(kind==="return"&&voiding?"void":kind),body,{timeout:12000});
      if(kind==="return"){
        const result=data?.data;
        if(!("event" in body)||result?.origin!==row?.origin||result?.event!==body.event||
            result?.amount!==Number(amount)||result?.replay!==false||(voiding?!result.voidSale:!result.refund))throw Error();
        if(voiding)say(t("Void recorded. Pay once. Hold stock until sync. ","বাতিল নথিভুক্ত। একবার টাকা দিন। সিঙ্ক পর্যন্ত পণ্য আলাদা রাখুন। ")+row?.store_invoice+" · "+amount+" "+row?.currency);
        else say(t("Return recorded. Pay once and set items aside for inspection. ","ফেরত নথিভুক্ত হয়েছে। একবার টাকা দিন এবং পণ্য পরীক্ষার জন্য আলাদা রাখুন। ")+row?.store_invoice+" · "+amount+" "+row?.currency);
      }else say(t("Request recorded. Check delivery status.","অনুরোধ নথিভুক্ত হয়েছে। পাঠানোর অবস্থা দেখুন।"));
    }catch{
      say(t("Stop. Check the receipt history and count the drawer before handling cash. Do not pay twice.",
        "থামুন। নগদ দেওয়ার আগে রসিদের ইতিহাস দেখুন ও ড্রয়ার গুনুন। দুবার টাকা দেবেন না।"));
    }finally{reset();update(undefined);refresh(v=>v+1);wait(false);}
  }
  const field="rounded border bg-background p-2 w-full max-w-sm";
  return <details className="space-y-2 rounded-lg border p-3" onToggle={e=>show(e.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">{t("Store cash returns","দোকানে নগদ ফেরত")}</summary>
    <p>{t("Cash receipts only. Use the original operator, counter and open shift. Keep returned items separate for inspection.",
      "শুধু নগদ রসিদ। একই কর্মী, কাউন্টার ও চলমান শিফট ব্যবহার করুন। ফেরত পণ্য পরীক্ষার জন্য আলাদা রাখুন।")}</p>
    <p role="status" className="font-medium">{message}</p>
    {error&&<p role="alert">{t("History unavailable. Pause payouts.","ইতিহাস পাওয়া যাচ্ছে না। টাকা দেওয়া বন্ধ রাখুন।")}</p>}
    <Button type="button" variant="outline" disabled={busy} onClick={()=>refresh(v=>v+1)}>{t("Refresh returns","ফেরতের তথ্য হালনাগাদ")}</Button>
    {status&&<fieldset disabled={busy} className="space-y-3">
      {grant?<p>{store?t("Remaining","বাকি"):t("Cloud balance before pending uploads","বকেয়া পাঠানোর আগের ক্লাউড ব্যালেন্স")} · {grant.remaining} {grant.currency} · {t("Until","মেয়াদ")} {new Date(grant.valid_until).toLocaleString()}</p>
        :store?<p>{t("No allowance. Set a limit in cloud settings and wait for sync.","সীমা নেই। ক্লাউড সেটিংসে সীমা নির্ধারণ করে সিঙ্কের জন্য অপেক্ষা করুন।")}</p>:
        <div className="space-y-2"><p>{t("Up to 50,000 in store currency. Cloud corrections must wait for release or return delivery. Closing the shift releases unused receipts on sync.",
          "দোকানের মুদ্রায় সর্বোচ্চ ৫০,০০০। রসিদ বা ফেরত সিঙ্ক না হওয়া পর্যন্ত ক্লাউডে সংশোধন বন্ধ থাকবে। শিফট বন্ধ হলে সিঙ্কের সময় অব্যবহৃত রসিদ মুক্ত হবে।")}</p>
          <input className={field} inputMode="decimal" aria-label={t("Cash limit","নগদ সীমা")} value={amount} onChange={e=>enter(e.target.value)}/>
          <label className="flex items-center gap-2"><input type="checkbox" checked={corrections} onChange={e=>enable(e.target.checked)}/>
            {t("Also allow full voids, partial returns and paid replacement links","বাতিল, আংশিক ফেরত ও পরিশোধিত বিকল্প রসিদ অনুমোদন করুন")}</label>
          <Button type="button" disabled={!exact(amount)} onClick={()=>submit("grant")}>{t("Set 8-hour limit","৮ ঘণ্টার সীমা দিন")}</Button>
        </div>}
      {(filter||status.holds.length===100)&&<div>
        <input className={field} aria-label={t("Original sale UUID","বিক্রয়ের UUID")} value={lookup} onChange={e=>search(e.target.value.trim())}/>
        <Button type="button" onClick={()=>{reset();apply(lookup);update(undefined);refresh(v=>v+1);}}>{t("Find original receipt","মূল রসিদ খুঁজুন")}</Button>
      </div>}
      <ul className="max-h-96 space-y-2 overflow-auto">{status.holds.map(row=><li key={row.origin} className="space-y-2 rounded border p-2">
        <strong>{row.store_invoice} · {row.amount} {row.currency}</strong>
        <p>{t("Counter","কাউন্টার")} {row.counter_id} · {t("Shift","শিফট")} {row.shift_id}</p>
        {row.payout&&<p>{t("Cash recorded","নথিভুক্ত নগদ")} · {row.payout} {row.currency}</p>}
        {row.reason?<p>{row.void_sale?t("Cancelled. Do not pay again.","বাতিল হয়েছে। আবার টাকা দেবেন না।"):row.refund_id?t("Return recorded. Do not pay again.","ফেরত নথিভুক্ত। আবার টাকা দেবেন না।"):t("Released without payout","টাকা ছাড়াই মুক্ত")}
          {" · "}{row.needs_review?t("Review delivery","পাঠানোর তথ্য যাচাই করুন"):!store||row.confirmed_at?t("Confirmed","নিশ্চিত"):t("Awaiting cloud","ক্লাউডের অপেক্ষায়")}</p>:
          !store||terminal!==row.counter_id?<p>{t("Reserved at original store counter","মূল কাউন্টারে সংরক্ষিত")}</p>:
          current!==row?<Button type="button" variant="outline" onClick={()=>{reset();say("");choose(row.origin);}}>{t("Review receipt","রসিদ দেখুন")}</Button>:
          <div className="flex flex-wrap gap-2">
            {grant?.corrections&&<select aria-label={t("Operation","কাজ")} className={field} value={mode} onChange={e=>{
              changeMode(e.target.value);select("");enter("");count("");link("");pick(1);
            }}>
              <option value="return">{t("Full return","সম্পূর্ণ ফেরত")}</option>
              <option value="void">{t("Void entire sale","সম্পূর্ণ বিক্রয় বাতিল")}</option>
              <option value="partial">{t("Partial return","আংশিক ফেরত")}</option>
              <option value="exchange">{t("Link paid replacement","পরিশোধিত বিকল্প রসিদ সংযুক্ত করুন")}</option>
            </select>}
            {voiding&&<p role="alert" className="font-semibold">{t("This void records a cash payout. If cash was never received for this receipt, stop and reconcile it separately.",
              "বাতিল করলে নগদ ফেরত নথিভুক্ত হবে। এই রসিদে টাকা না পেলে থামুন এবং আলাদাভাবে হিসাব যাচাই করুন।")}</p>}
            {mode==="partial"&&<>
              <select aria-label={t("Receipt line","রসিদের পণ্য")} className={field} value={line} onChange={e=>{pick(Number(e.target.value));enter("");}}>
                {row.lines?.map((i,n)=><option key={n} value={n+1}>{n+1} · #{i.variant} × {i.quantity}</option>)}
              </select>
              <input aria-label={t("Units to return","ফেরতের পরিমাণ")} placeholder={t("Base units","মূল একক")} className={field} value={quantity} onChange={e=>{count(e.target.value);enter("");}}/>
              <p>{t("Check refund","ফেরতের টাকা যাচাই করুন")} · {partial.toFixed(2)} {row.currency} · {t("Further returns require cloud confirmation.","পরবর্তী ফেরতের জন্য ক্লাউড প্রয়োজন।")}</p>
            </>}
            {mode==="exchange"&&<>
              <p>{t("Use a separate, fully paid sale of equal value. Verify the cash received before refunding the original.","সমমূল্যের পরিশোধিত রসিদ বাছুন। মূল রসিদে ফেরতের আগে টাকা প্রাপ্তি যাচাই করুন।")}</p>
              <select aria-label={t("Paid replacement","বিকল্প রসিদ")} className={field} value={replacement} onChange={e=>link(e.target.value)}>
                <option value="">{t("Select replacement receipt","বিকল্প রসিদ বাছুন")}</option>
                {choices.map(x=><option key={x.origin} value={x.origin}>{x.store_invoice}</option>)}
              </select>
            </>}
            <input className={field} inputMode="decimal" placeholder={mode==="partial"?t("Re-enter refund","ফেরতের টাকা লিখুন"):t("Enter full receipt amount","পুরো রসিদের পরিমাণ লিখুন")} aria-label={t("Full amount","সম্পূর্ণ পরিমাণ")} value={amount} onChange={e=>enter(e.target.value)}/>
            <select className={field} aria-label={t("Reason","কারণ")} value={reason} onChange={e=>select(e.target.value)}>
              <option value="">{t("Select a reason","কারণ বাছুন")}</option>
              {voiding?<><option value="void_duplicate">{t("Duplicate sale","একই বিক্রয় দুবার")}</option>
                <option value="void_error">{t("Checkout error","বিক্রয়ে ভুল")}</option></>:<>
              <option value="damaged">{t("Damaged","ক্ষতিগ্রস্ত")}</option>
              <option value="wrong_item">{t("Wrong item","ভুল পণ্য")}</option>
              <option value="customer_request">{t("Customer request","ক্রেতার অনুরোধ")}</option></>}
            </select>
            <Button type="button" disabled={!eligible||!reason} onClick={()=>submit("return",row)}>{voiding?t("Void sale","বিক্রয় বাতিল"):t("Record cash return","নগদ ফেরত লিখুন")}</Button>
            <Button type="button" variant="outline" disabled={!matches} onClick={()=>submit("release",row)}>{t("Release without payout","টাকা না দিয়ে মুক্ত করুন")}</Button>
          </div>}
        {store&&row.needs_review&&<Button type="button" onClick={()=>submit("retry",row)}>{t("Retry delivery only","শুধু আবার পাঠান")}</Button>}
      </li>)}</ul>
    </fieldset>}
  </details>;
}
