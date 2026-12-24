import { useEffect, useReducer, useState } from "react";
import { View,Text } from "react-native";
import { DeskPanel, type DeskClient } from "@ezpos/pos-core";
import { Button,Field,ui } from "./ui";

export function RegisterDesk({api,bn,back,total}:{api:DeskClient;bn:boolean;back:()=>void;total:number}){
  const [,update]=useReducer(n=>n+1,0);
  const [desk]=useState(()=>new DeskPanel(api,bn,update));
  useEffect(()=>{desk.setLanguage(bn);},[desk,bn]);
  useEffect(()=>{void desk.refresh();},[desk]);
  useEffect(()=>{
    if(!desk.code) return;
    const timer=setTimeout(()=>desk.expire(),Math.max(0,desk.until-Date.now()+5));
    return ()=>clearTimeout(timer);
  },[desk,desk.until,desk.code]);
  const t=desk.text.bind(desk),menu=desk.menu;
  return <>
    <Text accessibilityRole="header" style={ui.heading}>{t("Requests and displays","অনুরোধ ও ডিসপ্লে")}</Text>
    <View style={ui.wrap}>
      <Button quiet title={t("Back","ফিরুন")} disabled={desk.busy} onPress={back}/>
      <Button quiet title={t("Refresh","রিফ্রেশ")} disabled={desk.busy} onPress={()=>void desk.refresh()}/>
    </View>
    <Text style={desk.error?ui.error:ui.label} accessibilityLiveRegion="polite">{desk.busy?t("Checking…","যাচাই হচ্ছে…"):desk.error||desk.message}</Text>
    {menu?.demand && <View style={ui.card}>
      <Field label={t("Requested product","পণ্যের নাম")} value={desk.name} editable={!desk.busy} maxLength={100}
        onChangeText={v=>{desk.name=v;update();}}/>
      <Field label={t("Requested units","পরিমাণ")} value={desk.quantity} editable={!desk.busy} maxLength={4} keyboardType="number-pad"
        onChangeText={v=>{desk.quantity=v;update();}}/>
      <Button title={t("Save request","অনুরোধ সংরক্ষণ")} onPress={()=>void desk.request()} disabled={desk.busy}/>
    </View>}
    {menu?.stock && <View style={ui.card}>
      <Text style={ui.heading}>{t("Recent stock alerts","সাম্প্রতিক মজুত সতর্কতা")}</Text>
      {!menu.alerts.length && <Text style={ui.detail}>{t("No unread stock alerts.","অপঠিত সতর্কতা নেই।")}</Text>}
      {menu.alerts.map(a=><View key={a.id} style={ui.card}>
        <Text style={ui.detail}>{a.title}</Text>
        <Button quiet title={t("Mark read","পড়েছি")} disabled={desk.busy} accessibilityLabel={t("Mark read","পড়েছি")+" · "+a.title} onPress={()=>void desk.read(a.id)}/>
      </View>)}
    </View>}
    {menu?.display && <View style={ui.card}>
      <Text style={ui.heading}>{t("Customer display","ক্রেতার ডিসপ্লে")}</Text>
      <Text style={ui.detail}>{t("Open /cfd on the shop web POS on the second screen. Enter the one-time code within 10 minutes, then refresh here.","দ্বিতীয় পর্দায় ওয়েব পিওএসের /cfd খুলুন। ১০ মিনিটের মধ্যে কোড দিয়ে এখানে রিফ্রেশ করুন।")}</Text>
      {!!desk.code && <Text style={ui.title} accessibilityLiveRegion="polite">{desk.code}</Text>}
      <Button quiet title={t("Pair display","ডিসপ্লে যুক্ত করুন")} disabled={desk.busy} onPress={()=>void desk.pair()}/>
      {menu.screens.map(s=><View key={s.id} style={ui.card}>
        <Text style={ui.label}>{s.name} · {s.connected?t("Online","অনলাইন"):t("Offline","অফলাইন")}</Text>
        {total>0 && <Button title={t("Show total","মোট দেখান")+" "+total.toFixed(2)}
          disabled={desk.busy||!s.connected} accessibilityLabel={t("Show total","মোট দেখান")+" "+total.toFixed(2)+" · "+s.name} onPress={()=>void desk.screen(s.id,"show",total)}/>}
        <Button quiet title={t("Clear display","ডিসপ্লে পরিষ্কার করুন")} disabled={desk.busy} accessibilityLabel={t("Clear display","ডিসপ্লে পরিষ্কার করুন")+" · "+s.name} onPress={()=>void desk.screen(s.id,"clear")}/>
        {menu.manage && <Button quiet title={desk.confirm===s.id?t("Confirm unpair","বিচ্ছিন্নকরণ নিশ্চিত করুন"):t("Unpair","বিচ্ছিন্ন করুন")}
          disabled={desk.busy} accessibilityLabel={(desk.confirm===s.id?t("Confirm unpair","বিচ্ছিন্নকরণ নিশ্চিত করুন"):t("Unpair","বিচ্ছিন্ন করুন"))+" · "+s.name} onPress={()=>void desk.screen(s.id,"revoke")}/>}
      </View>)}
      <Text style={ui.detail}>{t("Only the current quoted total is shown for 30 seconds. Review any payment changes with the customer.","শুধু বর্তমান মোট ৩০ সেকেন্ড দেখানো হবে। পরিবর্তন হলে ক্রেতাকে জানান।")}</Text>
      {!menu.manage && <Text style={ui.detail}>{t("Ask a settings manager to unpair a display.","বিচ্ছিন্ন করতে ম্যানেজারকে বলুন।")}</Text>}
    </View>}
    {menu && !menu.demand && !menu.stock && !menu.display && <Text>{t("Ask your manager for register access.","কাউন্টারের অনুমতির জন্য ম্যানেজারকে বলুন।")}</Text>}
    {menu?.setup && <Text style={ui.detail}>{t("For shop setup, sign in to the web POS and open Settings → Business operations.","দোকানের সেটআপের জন্য ওয়েব পিওএসের সেটিংস → ব্যবসা পরিচালনা খুলুন।")}</Text>}
  </>;
}
