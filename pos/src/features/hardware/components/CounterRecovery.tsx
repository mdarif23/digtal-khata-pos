import {useState} from "react";
import {useTranslation} from "react-i18next";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {usePermissions} from "@/hooks/usePermissions";
import {getBoundTerminalId,onStoreServer,isOfflineFallbackActive} from "@/api/axios";
import {useSessionStore} from "@/auth/sessionStore";
import {useOfflineStore} from "../../pos/offline/offlineStore";
import {listOutbox,registerScope} from "../../pos/offline/db";
import {destination} from "../../pos/offline/continuity";
import {compareQueue,protect,queueCopy,unlock} from "../../pos/offline/protection";
import {prepareResume} from "../../pos/offline/resume";

export function CounterRecovery(){
  const bn=useTranslation().i18n.language?.startsWith("bn");
  const manager=usePermissions().hasPermission("pos_terminal.manage");
  const [busy,setBusy]=useState(false);
  const [phrase,setPhrase]=useState("");
  const [file,setFile]=useState<File>();
  const [info,setInfo]=useState("");
  const store=onStoreServer();
  async function run(action:"prepare"|"export"|"compare"){
    if(busy)return;
    setBusy(true);setInfo("");
    try{
      const scope=registerScope("outbox"),target=destination();
      const state=useOfflineStore.getState();
      if(action==="prepare"){
        if(!store||!state.online||state.checkingFailed||!state.checkedAt||Date.now()-state.checkedAt>45000||isOfflineFallbackActive())
          throw Error("Reconnect");
        const end=await prepareResume(phrase,useSessionStore.getState(),state.connection,getBoundTerminalId());
        setInfo((bn?"মেয়াদ শেষ হবে ":"Prepared until ")+new Date(end).toLocaleString());
        return;
      }
      if(!manager)throw Error("Manager required.");
      if(action==="export"){
        const data=queueCopy(await listOutbox(),scope,target);
        const bytes=await protect(data,phrase,"queue");
        if(scope!==registerScope("outbox")||target!==destination())throw Error("Changed counter");
        const url=URL.createObjectURL(new Blob([bytes],{type:"application/octet-stream"}));
        const link=document.createElement("a");
        link.href=url;link.download="ezpos-queue-"+Date.now()+".bin";link.click();
        setTimeout(()=>URL.revokeObjectURL(url),2000);
        setInfo(bn?"ফাইল যাচাই করুন। মূল রসিদ মুছবেন না।":"Compare the saved file below. Keep the original records.");
      }else{
        if(!file||file.size>32*1024*1024+44)throw Error("Select a protected copy.");
        const data=await unlock(new Uint8Array(await file.arrayBuffer()),phrase,"queue");
        const result=compareQueue(data,await listOutbox(),scope,target);
        if(scope!==registerScope("outbox")||target!==destination())throw Error("Changed counter");
        setInfo((bn?"মিল / অনুপস্থিত / অমিল":"Matched / missing / conflicting")+" · "+result.matched+" / "+result.missing.length+" / "+result.conflicts.length+
          " · "+[...result.missing,...result.conflicts].slice(0,20).join(", "));
      }
    }catch{setInfo(bn?"কাউন্টার, বাকী রসিদ, সংযোগ ও পাসফ্রেজ যাচাই করুন।":"Check the counter, pending receipts and passphrase. Reload while connected to prepare access.");}
    finally{setBusy(false);setPhrase("");}
  }
  if(!store&&!manager)return null;
  return <details className="space-y-2 rounded border p-3 text-sm">
    <summary className="cursor-pointer">{bn?"অফলাইন প্রস্তুতি ও সুরক্ষিত কপি":"Offline preparation and encrypted copies"}</summary>
    <label>{bn?"আলাদা পাসফ্রেজ (কমপক্ষে ১৬ অক্ষর)":"Separate passphrase (16+ characters). Keep it apart from the file."}
      <Input type="password" autoComplete="new-password" value={phrase} onChange={e=>setPhrase(e.target.value)} maxLength={256}/></label>
    {store&&<><p>{bn?"শুধু এই পিসিতে সর্বোচ্চ ৮ ঘণ্টার জন্য।":"Up to 8 hours on this PC. Only the latest prepared operator can resume."}</p>
      <Button type="button" disabled={busy||phrase.length<16} onClick={()=>void run("prepare")}>{bn?"অফলাইন প্রস্তুত করুন":"Prepare offline cash checkout"}</Button></>}
    {manager&&<>
      <p>{bn?"এই কর্মীর বাকি রসিদ মাত্র। যাচাই করলে টাকা নেওয়া হবে না।":"Only this operator’s unsent records on this counter. Comparison never resubmits a sale."}</p>
      <Button type="button" disabled={busy||phrase.length<16} onClick={()=>void run("export")}>{bn?"কপি নিন":"Export encrypted queue"}</Button>
      <Input type="file" accept=".bin" aria-label={bn?"সুরক্ষিত ফাইল":"Protected file"} onChange={e=>setFile(e.target.files?.[0])}/>
      <Button type="button" disabled={busy||!file||phrase.length<16} onClick={()=>void run("compare")}>{bn?"তুলনা করুন":"Compare without importing"}</Button>
    </>}
    <p role="status" className="break-all">{info}</p>
  </details>;
}
