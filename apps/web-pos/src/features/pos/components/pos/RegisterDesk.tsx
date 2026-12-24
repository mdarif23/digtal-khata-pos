import { useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DeskPanel } from "@ezpos/pos-core";
import { Button } from "@/components/ui/button";
import { Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import api from "@/api/axios";

export function RegisterDesk({disabled,total}:{disabled:boolean;total:number}) {
  const [open,setOpen]=useState(false);
  const {i18n}=useTranslation();
  const bn=i18n?.language?.startsWith("bn") ?? false;
  const panel=useRef<DeskPanel|null>(null);
  const title=bn?"অনুরোধ ও ডিসপ্লে":"Requests and displays";
  return <>
    <Button size="sm" variant="outline" type="button" disabled={disabled} onClick={()=>setOpen(true)}>{title}</Button>
    <Dialog open={open} onOpenChange={next=>{if(!panel.current?.busy)setOpen(next);}}>
      {open && <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>
          {bn?"এই কাউন্টারের অনুরোধ ও মজুত সতর্কতা।":"Customer requests and stock alerts for this counter."}
        </DialogDescription></DialogHeader>
        <Tools panel={panel} bn={bn} total={disabled?0:total}/>
      </DialogContent>}
    </Dialog>
  </>;
}
function Tools({bn,total,panel}:{bn:boolean;total:number;panel:{current:DeskPanel|null}}){
  const [,update]=useReducer(n=>n+1,0);
  const [desk]=useState(()=>new DeskPanel({
    key:()=>crypto.randomUUID(),
    send:async <T,>(body:unknown)=>(await api.post<{data:T}>("/auth/device/desk",body)).data.data,
  },bn,update));
  useEffect(()=>{desk.setLanguage(bn);},[desk,bn]);
  useEffect(()=>{panel.current=desk;void desk.refresh();return ()=>{panel.current=null;};},[desk,panel]);
  useEffect(()=>{
    if(!desk.code)return;
    const timer=setTimeout(()=>desk.expire(),Math.max(0,desk.until-Date.now()+5));
    return ()=>clearTimeout(timer);
  },[desk,desk.until,desk.code]);
  const t=desk.text.bind(desk), menu=desk.menu;
  return <div className="grid gap-4 text-sm">
    <div role="status" aria-live="polite">{desk.busy?t("Checking…","যাচাই হচ্ছে…"):desk.message}</div>
    {desk.error && <p role="alert">{desk.error}</p>}
    <Button type="button" disabled={desk.busy} variant="outline" onClick={()=>void desk.refresh()}>{t("Refresh","রিফ্রেশ")}</Button>
    {menu?.demand && <form className="grid gap-2" onSubmit={e=>{e.preventDefault();void desk.request();}}>
      <h3 className="font-semibold">{t("Record a product request","পণ্যের অনুরোধ লিখুন")}</h3>
      <label>{t("Requested product","পণ্যের নাম")}
        <Input value={desk.name} disabled={desk.busy} maxLength={100} onChange={e=>{desk.name=e.target.value;update();}}/></label>
      <label>{t("Requested units","পরিমাণ")}
        <Input value={desk.quantity} disabled={desk.busy} inputMode="numeric" maxLength={4} onChange={e=>{desk.quantity=e.target.value;update();}}/></label>
      <Button type="submit" disabled={desk.busy}>{t("Save request","অনুরোধ সংরক্ষণ")}</Button>
    </form>}
    {menu?.stock && <section className="grid gap-2">
      <h3 className="font-semibold">{t("Recent stock alerts","সাম্প্রতিক মজুত সতর্কতা")}</h3>
      {!menu.alerts.length && <p>{t("No unread stock alerts.","অপঠিত সতর্কতা নেই।")}</p>}
      {menu.alerts.map(a=><div key={a.id} className="flex flex-wrap items-center justify-between gap-2">
        <span className="break-all">{a.title}</span>
        <Button size="sm" variant="outline" disabled={desk.busy} aria-label={t("Mark read","পড়েছি")+" · "+a.title} onClick={()=>void desk.read(a.id)}>{t("Mark read","পড়েছি")}</Button>
      </div>)}
    </section>}
    {menu?.display && <section className="grid gap-2">
      <h3 className="font-semibold">{t("Customer display","ক্রেতার ডিসপ্লে")}</h3>
      <p>{t("Open /cfd on the shop web POS on the second screen. Enter the one-time code within 10 minutes, then refresh here.","দ্বিতীয় পর্দায় ওয়েব পিওএসের /cfd খুলুন। ১০ মিনিটের মধ্যে কোড দিয়ে এখানে রিফ্রেশ করুন।")}</p>
      {desk.code && <strong className="text-xl tracking-widest" role="status">{desk.code}</strong>}
      <Button variant="outline" disabled={desk.busy} onClick={()=>void desk.pair()}>{t("Pair display","ডিসপ্লে যুক্ত করুন")}</Button>
      {menu.screens.map(s=><div key={s.id} className="grid gap-2 rounded-md border p-3">
        <strong className="break-all">{s.name} · {s.connected?t("Online","অনলাইন"):t("Offline","অফলাইন")}</strong>
        <div className="flex flex-wrap gap-2">
          {total>0 && <Button disabled={!s.connected||desk.busy} aria-label={t("Show total","মোট দেখান")+" "+total.toFixed(2)+" · "+s.name} onClick={()=>void desk.screen(s.id,"show",total)}>{t("Show total","মোট দেখান")} {total.toFixed(2)}</Button>}
          <Button variant="outline" disabled={desk.busy} aria-label={t("Clear display","ডিসপ্লে পরিষ্কার করুন")+" · "+s.name} onClick={()=>void desk.screen(s.id,"clear")}>{t("Clear display","ডিসপ্লে পরিষ্কার করুন")}</Button>
          {menu.manage && <Button variant="outline" disabled={desk.busy} aria-label={(desk.confirm===s.id?t("Confirm unpair","বিচ্ছিন্নকরণ নিশ্চিত করুন"):t("Unpair","বিচ্ছিন্ন করুন"))+" · "+s.name} onClick={()=>void desk.screen(s.id,"revoke")}>
            {desk.confirm===s.id?t("Confirm unpair","বিচ্ছিন্নকরণ নিশ্চিত করুন"):t("Unpair","বিচ্ছিন্ন করুন")}</Button>}
        </div>
      </div>)}
      <p>{t("Only the current basket total is shown for 30 seconds. Review any payment changes with the customer.","শুধু বর্তমান মোট ৩০ সেকেন্ড দেখানো হবে। পরিবর্তন হলে ক্রেতাকে জানান।")}</p>
      {!menu.manage && <p>{t("Ask a settings manager to unpair a display.","বিচ্ছিন্ন করতে ম্যানেজারকে বলুন।")}</p>}
    </section>}
    {menu && !menu.demand && !menu.stock && !menu.display && <p>{t("Ask your manager for register access.","কাউন্টারের অনুমতির জন্য ম্যানেজারকে বলুন।")}</p>}
    {menu?.setup && <p>{t("For shop setup, sign in to the web POS and open Settings → Business operations.","দোকানের সেটআপের জন্য ওয়েব পিওএসের সেটিংস → ব্যবসা পরিচালনা খুলুন।")}</p>}
  </div>;
}
