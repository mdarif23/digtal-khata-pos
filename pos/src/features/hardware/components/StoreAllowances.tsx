import {TeamLimits,type Policy} from "./TeamDesk";
import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import api from "@/api/axios";
import {Button} from "@/components/ui/button";

const path="/sales/store-work";
const labels={
  collection:["Customer invoice","ক্রেতার চালান"],supplier:["Supplier bill","সরবরাহকারীর বিল"],
  spend:["New cash expense","নতুন নগদ খরচ"],order:["New purchase","নতুন ক্রয়"],
  count:["Count assigned stock","বরাদ্দ পণ্য গুনুন"],dispatch:["Request a transfer","স্থানান্তরের অনুরোধ"]
} as const;
type Kind=keyof typeof labels;
type Choice={id:number;label:string;balance?:string;tracking?:"none"|"batch"|"serial"};
type Line={variant:number;label:string;tracking:string;quantity:number;cost:number;received:number;batch?:string;expiry?:string;manufactured?:string;serials?:string[]};
export type FlexibleJob={id:string;target:number;kind:string;digest:string;expires_at:string;assigned?:string;
  terms:{label:string;amount:number;currency:string;team?:(Policy & {rule:string});manifest?:{direction:"in"|"out";lines:{variant:number;quantity:number}[]};allowance?:{serials?:string[];tracking?:string;unitCost?:number;day:string;paymentAllowed:boolean;balance:number}};
  action:string|null;recorded_at:string|null;event:string|null;attached?:boolean;confirmed_at:string|null;needs_review:boolean|null;
  counter_id:number|null;shift_id:number|null;posting_id?:number|null;remote_posting:number|null;
  instruction?:{amount?:number;title?:string;payee?:string;lines?:Line[];reason?:string;observed?:number;expected?:number;quantity?:number;variant?:number}};
const field="w-full max-w-xs rounded border bg-background px-2 py-1.5";
const cash=(v:string)=>/^\d+(\.\d{1,2})?$/.test(v)&&Number(v)<=50000;
const whole=(v:string)=>/^\d+$/.test(v)&&Number(v)<=50000;
function useCopy(){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  return (en:string,local:string)=>bn?local:en;
}

function Search({kind,select}:{kind:string;select:(v:Choice)=>void}){
  const t=useCopy();
  const [q,search]=useState("");
  const [rows,set]=useState<Choice[]>();
  const [failed,fail]=useState(false);
  useEffect(()=>{
    const c=new AbortController();
    set(undefined);fail(false);
    const timer=setTimeout(()=>{
      api.get(path,{params:{options:kind,q},timeout:8000,signal:c.signal}).then(({data})=>{
        if(!c.signal.aborted && Array.isArray(data.data))set(data.data);
      }).catch(()=>{if(!c.signal.aborted)fail(true);});
    },200);
    return ()=>{c.abort();clearTimeout(timer);};
  },[q,kind]);
  return <div className="space-y-2">
    <input className={field} placeholder={t("Search by name or number","নাম বা নম্বর দিয়ে খুঁজুন")} value={q} maxLength={80} onChange={e=>search(e.target.value)}/>
    {failed?<p role="alert">{t("Search unavailable. Try again.","খুঁজে পাওয়া যাচ্ছে না। আবার চেষ্টা করুন।")}</p>:
      !rows?<p>{t("Searching…","খোঁজা হচ্ছে…")}</p>:!rows.length?<p>{t("No matches","কিছু পাওয়া যায়নি")}</p>:
      <ul className="max-h-40 overflow-auto divide-y">{rows.map(r=><li key={r.id}>
        <button type="button" className="w-full py-2 text-left hover:bg-muted" onClick={()=>select(r)}>
          {r.label} · #{r.id} {r.balance!=null?" · "+r.balance:""}
        </button>
      </li>)}</ul>}
  </div>;
}

export function IssueAllowance({refresh}:{refresh:()=>void}){
  const t=useCopy();
  const [policy,configure]=useState<Policy>();
  const [active,toggle]=useState(false);
  const [kind,choose]=useState<Kind>("collection");
  const [row,select]=useState<Choice>();
  const [value,enter]=useState("");
  const [message,say]=useState("");
  const [busy,wait]=useState(false);
  const stock=kind==="count"||kind==="dispatch";
  async function issue(){
    if(!row||busy||!window.confirm(policy?t("Confirm employee allocation","কর্মীর বরাদ্দ নিশ্চিত করুন")+" #"+policy.employee+" · "+row.label+" · "+value:t("Reserve one use for up to eight hours? The document may stay locked until sync.",
      "সর্বোচ্চ আট ঘণ্টার জন্য একবার ব্যবহারের অনুমতি দেবেন? সিঙ্ক হওয়া পর্যন্ত নথি বন্ধ থাকতে পারে।")+" "+row.label+" · "+value))return;
    wait(true);
    const id=crypto.randomUUID();
    try{
      const r=await api.post(path,{id,kind,target:row.id,amount:Number(value),flexible:true,confirm:true,...(policy&&{team:policy})},{timeout:15000});
      if(r.data?.data?.id!==id)throw Error();
      say(t("Allocated. Verify on the store before disconnecting.","বরাদ্দ হয়েছে। সংযোগ বন্ধের আগে দোকানে যাচাই করুন।"));
      select(undefined);enter("");
    }catch{say(t("Check history, policy and available balance before retrying.","আবার চেষ্টা করার আগে ইতিহাস, নীতি ও বকেয়া দেখুন।"));}
    finally{wait(false);refresh();}
  }
  return <section className="space-y-2 rounded border p-3">
    <Button type="button" variant="outline" onClick={()=>toggle(!active)}>{t("Allocate offline limits","অফলাইন সীমা বরাদ্দ")}</Button>
    {active&&<fieldset disabled={busy} className="space-y-2">
      <TeamLimits policy={policy} set={configure} repeatable={kind==="collection"||kind==="supplier"}/>
      {!policy&&<p>{t("One use per limit, by you only. Ends at business day change or eight hours. Unused amounts are released on sync.",
        "প্রতি সীমা শুধু আপনি একবার ব্যবহার করতে পারবেন। ব্যবসার দিন বদলালে বা আট ঘণ্টা পর শেষ। অব্যবহৃত অংশ সিঙ্ক হলে মুক্ত হবে।")}</p>}
      <select className={field} aria-label={t("Allowance type","বরাদ্দের ধরন")} value={kind}
        onChange={e=>{choose(e.target.value as Kind);configure(undefined);select(undefined);enter("");say("");}}>
        {(Object.keys(labels) as Kind[]).map(k=><option key={k} value={k}>{t(labels[k][0],labels[k][1])}</option>)}
      </select>
      {row?<><p>{row.label} · #{row.id} {row.balance!=null?" · "+row.balance:""}</p>
        <button type="button" className="underline" onClick={()=>{select(undefined);enter("");}}>{t("Change selection","নির্বাচন বদলান")}</button>
        <label className="block">{stock?t("Maximum units","সর্বোচ্চ একক"):t("Maximum amount","সর্বোচ্চ পরিমাণ")}
          <input className={field} value={value} inputMode="decimal" onChange={e=>enter(e.target.value)}/></label>
        <Button type="button" disabled={!(stock?whole(value):cash(value))||!Number(value)||(!(policy&&kind==="count")&&Number(value)>Number(row.balance??50000))||!!policy&&(!policy.employee||!policy.each||!policy.threshold||policy.each>policy.daily||Number(value)>policy.daily||policy.daily>50000)}
          onClick={issue}>{t("Allocate limit","সীমা দিন")}</Button></>:<Search kind={kind} select={select}/>}
    </fieldset>}
    <p role="status">{message}</p>
  </section>;
}

function PurchaseLines({rows,set}:{rows:Line[];set:(r:Line[])=>void}){
  const t=useCopy();
  const [product,pick]=useState<Choice>();
  const [qty,order]=useState("1"),[received,receive]=useState("0"),[cost,price]=useState("");
  const [batch,lot]=useState(""),[expiry,expire]=useState(""),[manufactured,made]=useState(""),[serial,scan]=useState("");
  const serials=serial.split(/[,\n]/).map(x=>x.trim()).filter(Boolean);
  const tracked=Number(received)>0 && product?.tracking;
  function reset(){pick(undefined);order("1");receive("0");price("");lot("");expire("");made("");scan("");}
  return <div className="space-y-2 rounded border p-2">
    {rows.map((x,j)=><p key={x.variant}>{x.label} · {x.quantity} × {x.cost} · {t("Received","প্রাপ্ত")} {x.received}
      <button type="button" className="ml-3 underline" onClick={()=>set(rows.filter((_,n)=>n!==j))}>{t("Remove","বাদ দিন")}</button></p>)}
    {product?<><strong>{product.label}</strong>
      <div className="grid gap-2 sm:grid-cols-3">
        <label>{t("Order units","ক্রয়ের একক")}<input className={field} inputMode="numeric" value={qty} onChange={e=>order(e.target.value)}/></label>
        <label>{t("Unit cost","একক মূল্য")}<input className={field} inputMode="decimal" value={cost} onChange={e=>price(e.target.value)}/></label>
        <label>{t("Receive now","এখন গ্রহণ")}<input className={field} inputMode="numeric" value={received} onChange={e=>receive(e.target.value)}/></label>
      </div>
      {tracked==="batch"&&<div className="grid gap-2 sm:grid-cols-3">
        <label>{t("Batch","ব্যাচ")}<input className={field} maxLength={80} value={batch} onChange={e=>lot(e.target.value)}/></label>
        <label>{t("Manufactured","উৎপাদন")}<input className={field} type="date" value={manufactured} onChange={e=>made(e.target.value)}/></label>
        <label>{t("Expiry","মেয়াদ")}<input className={field} type="date" value={expiry} onChange={e=>expire(e.target.value)}/></label>
      </div>}
      {tracked==="serial"&&<label>{t("Serials, one per line","প্রতি লাইনে একটি সিরিয়াল")}<textarea className={field} value={serial} onChange={e=>scan(e.target.value)}/></label>}
      <Button type="button" variant="outline" disabled={!whole(qty)||!Number(qty)||!whole(received)||Number(received)>Number(qty)
        ||!cash(cost)||!Number(cost)||rows.some(x=>x.variant===product.id)
        ||(tracked==="batch"&&!batch.trim())||(tracked==="serial"&&(serials.length!==Number(received)||new Set(serials).size!==serials.length||serials.length>50))}
        onClick={()=>{set([...rows,{variant:product.id,label:product.label,tracking:product.tracking!,quantity:Number(qty),cost:Number(cost),received:Number(received),
          ...(tracked==="batch"?{batch,...(expiry&&{expiry}),...(manufactured&&{manufactured})}:tracked==="serial"?{serials}:{})}]);reset();}}>
        {t("Add line","পণ্য যোগ করুন")}</Button>
      <button type="button" className="ml-2 underline" onClick={reset}>{t("Cancel line","লাইন বাতিল")}</button>
    </>:rows.length<10&&<Search kind="catalog" select={pick}/>}
  </div>;
}

// Keep the original event visible on printed copies. Browser print is always
// initiated by a user and never dispatches a second drawer command.
export function StoreVoucher({job,store}:{job:FlexibleJob;store:boolean}){
  const t=useCopy();
  const [photo,view]=useState("");
  const [error,fail]=useState(false);
  const i=job.instruction;
  if(!i)return null;
  const direction=job.kind==="collection"?t("Collection receipt","আদায়ের রসিদ"):t("Payment voucher","পরিশোধের ভাউচার");
  const rows=[i.amount?direction+" · "+i.amount+" "+job.terms.currency:t("Inventory record","মজুত নথি"),
    job.terms.label+" · #"+job.target,
    i.title?i.title+" · "+i.payee:"",
    job.kind==="collection"||job.kind==="supplier"?t("Remaining on this invoice","এই চালানে বাকি")+" "+(job.terms.allowance!.balance-i.amount!).toFixed(2):"",
    i.reason?i.reason+" · "+i.expected+" → "+i.observed:"",
    i.variant?"#"+i.variant+" × "+i.quantity:"",
    ...(i.lines??[]).map(x=>"#"+x.variant+" · "+x.quantity+" × "+x.cost+" · "+t("Received","প্রাপ্ত")+" "+x.received),
    t("Counter / shift","কাউন্টার / শিফট")+" "+job.counter_id+" / "+job.shift_id,
    job.recorded_at&&new Date(job.recorded_at).toLocaleString(),job.event,
    job.needs_review?t("Review required","যাচাই প্রয়োজন"):!store||job.confirmed_at?t("Cloud confirmed","ক্লাউডে নিশ্চিত"):t("Pending cloud posting","ক্লাউডে পাঠানো বাকি")].filter(Boolean).join("\n");
  function print(){
    const w=window.open("","_blank","width=440,height=620");
    if(!w){fail(true);return;}
    w.opener=null;
    w.document.title="ezPos";
    w.document.body.style.whiteSpace="pre-wrap";
    w.document.body.style.overflowWrap="anywhere";
    w.document.body.textContent="ezPos\n"+rows;
    w.print();
  }
  return <details><summary className="cursor-pointer underline">{t("View record and print","নথি দেখুন ও প্রিন্ট করুন")}</summary>
    <p className="whitespace-pre-line break-words">{rows}</p>
    <Button type="button" variant="outline" onClick={print}>{t("Print copy","কপি প্রিন্ট")}</Button>
    {job.attached&&<Button type="button" variant="outline" onClick={async()=>{
      try{
        const r=await api.get(path,{params:{photo:job.id}});
        if(!r.data?.data)throw Error();
        view("data:image/jpeg;base64,"+r.data.data);
      }catch{fail(true);}
    }}>{t("View evidence","প্রমাণ দেখুন")}</Button>}
    {photo&&<img src={photo} alt={t("Expense receipt","খরচের রসিদ")} className="max-h-64"/>}
    {error&&<p role="alert">{t("Cannot open the copy.","কপি খোলা যাচ্ছে না।")}</p>}
  </details>;
}

export function ExecuteAllowance({job,refresh}:{job:FlexibleJob;refresh:(message:string)=>void}){
  const t=useCopy();
  const [amount,enter]=useState(job.kind==="order"?"0":"");
  const [lines,set]=useState<Line[]>([]);
  const [title,describe]=useState(""),[payee,name]=useState("");
  const [product,pick]=useState<Choice>();
  const [recount,again]=useState(""),[lot,batch]=useState(""),[serials,scan]=useState("");
  const [reason,reasonFor]=useState("count");
  const [photo,attach]=useState<string>();
  const [message,say]=useState("");
  const [busy,wait]=useState(false);
  const [approved,approve]=useState(false);
  const type=job.kind as Kind,limit=job.terms.amount,a=job.terms.allowance!;
  const count=type==="count",transfer=type==="dispatch",order=type==="order";
  const stock=count||transfer;
  const total=lines.reduce((v,x)=>v+x.quantity*Math.round(x.cost*100),0)/100;
  const received=lines.reduce((v,x)=>v+x.received*Math.round(x.cost*100),0)/100;
  const value=Number(amount);
  const loss=Number(job.assigned)-value;
  const assigned=job.terms.team;
  const charge=count?Math.abs(loss):order?total:value;
  const review=assigned&&(charge>=assigned.threshold||count&&loss<0);
  const serialList=serials.split(/[,\n]/).map(v=>v.trim()).filter(Boolean);
  const valid=count?whole(amount)&&Math.abs(loss)<=limit&&(loss===0)===(reason==="count")&&(loss<0)===(reason==="found")
    &&(!assigned||loss===0||whole(recount)&&Number(recount)===value)
    &&(a.tracking!=="serial"||serialList.length===Math.abs(loss))&&(a.tracking!=="batch"||!loss||lot.trim()):
    transfer?whole(amount)&&value>0&&value<=limit&&product:
    cash(amount)&&value<=limit&&(order?lines.length&&total<=limit&&value<=received&&(!value||a.paymentAllowed):
      value>0&&(type!=="spend"||title.trim()&&payee.trim()));
  async function save(){
    if(!approved||busy||!valid)return;
    const action=review?t("Request approval only. Do not hand over cash or goods.","শুধু অনুমোদনের অনুরোধ। টাকা বা পণ্য হস্তান্তর করবেন না।"):count?t("Counted","গণনা"):transfer?t("Request only. Do not ship.","শুধু অনুরোধ। পাঠাবেন না।"):
      type==="collection"?t("Receive cash once","একবার নগদ নিন"):t("Pay cash once","একবার নগদ দিন");
    const details=[job.terms.label,action+" "+amount+(stock?"":" "+job.terms.currency),title,payee,product?.label,
      ...lines.map(x=>x.label+" · "+x.quantity+" × "+x.cost+" · "+t("Received","প্রাপ্ত")+" "+x.received)];
    if(!window.confirm(details.filter(Boolean).join("\n")))return;
    const instruction={type,approved,...(count?{expected:Number(job.assigned),observed:value,reason,
        ...(assigned&&loss!==0&&{recount:Number(recount)}),...(a.tracking==="batch"&&loss!==0&&{batch:lot}),
        ...(a.tracking==="serial"&&loss!==0&&{serials:serialList})}:
      transfer?{variant:product!.id,quantity:value}:{amount:value,...(order?{lines:lines.map(({label:_,...x})=>x)}:
        type==="spend"?{title,payee,photo}:{})})};
    wait(true);say("");
    const event=crypto.randomUUID();
    try{
      const {data}=await api.post(path,{id:job.id,event,amount:limit,digest:job.digest,instruction,action:"completed",confirm:true},{timeout:20000});
      const r=data?.data;
      if(r?.id===job.id&&r.event===event&&r.action==="pending"){
        refresh(t("Awaiting approval. Open Staff approvals within five minutes. Do not exchange cash or goods.",
          "অনুমোদন বাকি। পাঁচ মিনিটের মধ্যে কর্মীর অনুমোদন খুলুন। টাকা বা পণ্য হস্তান্তর করবেন না।"));return;
      }
      if(r?.id!==job.id||r.event!==event||r.action!=="completed"||r.replay!==false)throw Error();
      refresh(t("Recorded once","একবার নথিভুক্ত হয়েছে")+" · "+action+" "+amount+" · "+event);
    }catch(error){
      const reply=(error as {response?:{status?:number;data?:{message?:string}}}).response;
      if(reply?.status===409 && reply.data?.message?.startsWith("Stock is reserved.")){
        say(t("Stock is reserved. Reconcile browser, card and transfer holds before recounting.",
          "পণ্য সংরক্ষিত। আবার গোনার আগে ব্রাউজার, কার্ড ও স্থানান্তরের বরাদ্দ যাচাই করুন।"));
        return;
      }
      if(reply?.status===409 && reply.data?.message && !reply.data.message.startsWith("Already recorded")){
        say(t("Check the details before continuing. ","চালিয়ে যাওয়ার আগে তথ্য যাচাই করুন। ")+reply.data.message);
        return;
      }
      refresh(t("Stop. Check history and physical balances before another attempt.","থামুন। আবার চেষ্টা করার আগে ইতিহাস ও হিসাব যাচাই করুন।"));
    }finally{wait(false);approve(false);}
  }
  async function upload(file?:File){
    attach(undefined);say("");
    if(!file)return;
    wait(true);
    try{
      if(file.type!=="image/jpeg"||file.size>5000000)throw Error();
      const image=await createImageBitmap(file);
      const canvas=document.createElement("canvas");
      const scale=Math.min(1,800/Math.max(image.width,image.height));
      canvas.width=image.width*scale;canvas.height=image.height*scale;
      canvas.getContext("2d")!.drawImage(image,0,0,canvas.width,canvas.height);image.close();
      let jpeg=canvas.toDataURL("image/jpeg",0.65).split(",")[1]!;
      if(jpeg.length>60000)jpeg=canvas.toDataURL("image/jpeg",0.4).split(",")[1]!;
      if(jpeg.length>60000)throw Error();
      attach(jpeg);
    }catch{say(t("Choose a smaller JPEG. No image attached.","ছোট JPEG দিন। ছবি যুক্ত হয়নি।"));}
    finally{wait(false);}
  }
  return <fieldset className="w-full space-y-2 rounded border p-3" disabled={busy} onChange={()=>approve(false)}>
    <p>{t("Business day","ব্যবসার দিন")} {a.day} · {assigned?.repeat?t("Partial payments enabled","আংশিক পরিশোধ চালু"):t("Single use","একবার ব্যবহার")} · {limit} {stock?t("units","একক"):job.terms.currency}</p>
    {(type==="collection"||type==="supplier")&&<p>{t("Invoice balance","চালানে বাকি")} {a.balance}</p>}
    {type==="spend"&&<>
      <label className="block">{t("Expense title","খরচের নাম")}<input className={field} maxLength={80} value={title} onChange={e=>describe(e.target.value)}/></label>
      <label className="block">{t("Payee","প্রাপক")}<input className={field} maxLength={80} value={payee} onChange={e=>name(e.target.value)}/></label>
      <label className="block">{t("Optional receipt photo","রসিদের ছবি (ঐচ্ছিক)")}<input type="file" accept="image/jpeg" onChange={e=>upload(e.target.files?.[0])}/></label>
      {photo&&<img alt="Receipt" className="max-h-32" src={"data:image/jpeg;base64,"+photo}/>}
    </>}
    {order&&<><PurchaseLines rows={lines} set={v=>{set(v);approve(false);}}/>
      <p>{t("Order total","ক্রয় মূল্য")} {total.toFixed(2)} · {t("Received value","প্রাপ্ত মূল্য")} {received.toFixed(2)}</p>
      <p>{t("Hold received items separately. Pay only against received units.","প্রাপ্ত পণ্য আলাদা রাখুন। শুধু প্রাপ্ত পণ্যের দাম দিন।")}</p></>}
    {transfer&&<><p>{t("Request a draft only. Do not ship stock.","শুধু খসড়ার অনুরোধ। পণ্য পাঠাবেন না।")}</p>
      {product?<button type="button" className="underline" onClick={()=>{pick(undefined);approve(false);}}>{product.label} ×</button>:<Search kind="catalog" select={pick}/>}</>}
    {count&&<><p>{t("Count assigned units only","শুধু বরাদ্দ পণ্য গুনুন")} · {job.assigned}</p>
      <select className={field} aria-label={t("Count reason","গণনার কারণ")} value={reason} onChange={e=>reasonFor(e.target.value)}>
        <option value="count">{t("Matches","মিলেছে")}</option><option value="damage">{t("Damage","ক্ষতি")}</option>
        <option value="waste">{t("Waste","অপচয়")}</option><option value="shortage">{t("Shortage","ঘাটতি")}</option>
        {assigned&&a.unitCost&&<option value="found">{t("Found stock · hold for review","অতিরিক্ত পণ্য · যাচাই প্রয়োজন")}</option>}
      </select>
      {assigned&&loss!==0&&<label className="block">{t("Recount units","আবার গুনুন")}<input className={field} value={recount} onChange={e=>again(e.target.value)}/></label>}
      {a.tracking==="batch"&&loss!==0&&<label>{t("Batch","ব্যাচ")}<input className={field} value={lot} onChange={e=>batch(e.target.value)}/></label>}
      {a.tracking==="serial"&&a.serials&&<p>{t("Assigned serials","বরাদ্দ সিরিয়াল")} · {a.serials.join(", ")}</p>}
      {a.tracking==="serial"&&loss!==0&&<label>{t("Changed serials","পরিবর্তিত সিরিয়াল")}<textarea className={field} value={serials} onChange={e=>scan(e.target.value)}/></label>}
      </>}
    <label className="block">{count?t("Units counted","গণনা করা একক"):transfer?t("Units requested","অনুরোধের পরিমাণ"):t("Actual cash","প্রকৃত নগদ")}
      <input className={field} inputMode="decimal" value={amount} disabled={order&&!a.paymentAllowed} onChange={e=>enter(e.target.value)}/></label>
    <label className="block"><input type="checkbox" checked={approved} onChange={e=>{e.stopPropagation();approve(e.target.checked);}}/> {assigned?t("I verified these details","তথ্য যাচাই করেছি"):t("I approve these details as owner","মালিক হিসেবে এই তথ্য অনুমোদন করছি")}</label>
    <Button type="button" disabled={!valid||!approved||!!assigned&&charge>assigned.each||Date.parse(job.expires_at)<=Date.now()} onClick={save}>{review?t("Request approval","অনুমোদন চান"):t("Confirm once","একবার নিশ্চিত করুন")}</Button>
    <p role="status">{message}</p>
  </fieldset>;
}
