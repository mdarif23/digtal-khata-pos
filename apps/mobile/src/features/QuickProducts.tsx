import { useState } from "react";
import { View, Text, useWindowDimensions } from "react-native";
import type { Variant } from "../platform/cash";
import { changeQuickKeys, type QuickKey } from "../platform/quickKeys";
import { Button, Field, ui } from "./ui";

type Props = {
  initial:QuickKey[]; bn:boolean; busy:boolean;
  pick:(id:number)=>void; save:(keys:QuickKey[])=>void; back:()=>void;
  search:(q:string,after:number)=>Promise<{items:Variant[];more:boolean}>;
  run:(work:()=>Promise<void>)=>Promise<void>;
};
export function QuickProducts({initial,bn,busy,pick,save,back,search,run}:Props){
  const t=(en:string,local:string)=>bn?local:en;
  const [draft,setDraft]=useState(initial);
  const [edit,setEdit]=useState(!initial.length);
  const [q,setQ]=useState("");
  const [results,setResults]=useState<Variant[]>();
  const [more,setMore]=useState(false);
  const {width,fontScale}=useWindowDimensions();
  const columns=width/fontScale>=650?3:width/fontScale>=390?2:1;
  const find=(after=0)=>void run(async()=>{
    const page=await search(q,after);
    setResults(page.items);
    setMore(page.more);
  });
  const canSave=draft!==initial && draft.every(key=>key.label.trim()) &&
    new Set(draft.map(i=>i.variantId)).size===draft.length;
  return <>
    <Text accessibilityRole="header" style={ui.heading}>{t("Quick products","দ্রুত পণ্য")}</Text>
    <Button title={t("Back to products","পণ্যে ফিরুন")} disabled={busy} quiet onPress={back}/>
    {!edit ? <>
      <Text style={ui.detail}>{t("Choose a product, then check the selling unit and stock.","পণ্য বেছে বিক্রয় একক ও মজুত যাচাই করুন।")}</Text>
      <Button title={t("Edit speed keys","দ্রুত পণ্য সাজান")} disabled={busy} quiet onPress={()=>setEdit(true)}/>
      <View style={ui.wrap}>
        {initial.map((key,index)=><View key={index} style={{width:columns===3?"30%":columns===2?"47%":"100%"}}>
          <Button title={key.label} disabled={busy} onPress={()=>pick(key.variantId)}/>
        </View>)}
      </View>
    </> : <>
      {!!initial.length && <Button title={t("Cancel edit","সম্পাদনা বাতিল")} disabled={busy} quiet
        onPress={()=>{setDraft(initial);setEdit(false);}}/>}
      <Text accessibilityLiveRegion="polite" style={ui.detail}>
        {draft.length}/60 · {t("Only your login will change. Save before leaving.","শুধু আপনার তালিকা বদলাবে। ফেরার আগে সংরক্ষণ করুন।")}
      </Text>
      <Button title={t("Save speed keys","দ্রুত পণ্য সংরক্ষণ")} disabled={busy || !canSave} onPress={()=>save(draft)}/>
      <Field label={t("Name or SKU","নাম বা SKU")} value={q} editable={!busy} maxLength={120}
        onChangeText={value=>{setQ(value);setResults(undefined);setMore(false);}}
        onSubmitEditing={()=>find()} returnKeyType="search"/>
      <Button title={t("Find products","পণ্য খুঁজুন")} disabled={busy} onPress={()=>find()}/>
      {results && !results.length && <Text style={ui.detail}>{t("No matches","পাওয়া যায়নি")}</Text>}
      {results?.map(v=><Button key={v.id} quiet title={t("Pin ","যোগ করুন ")+v.name+" · "+(v.sku || "#"+v.id)}
        disabled={busy || draft.length>=60 || draft.some(i=>i.variantId===v.id)}
        onPress={()=>setDraft(changeQuickKeys(draft,{action:"pin",id:v.id,name:v.name+" · "+(v.sku||"#"+v.id)}))}/>)}
      {more && results?.length ? <Button title={t("Next products","পরবর্তী পণ্য")} disabled={busy}
        onPress={()=>find(results[results.length-1]!.id)}/> : null}
      {draft.map((key,index)=><View style={ui.card} key={key.variantId+"-"+index}>
        <Field label={t("Speed key ","দ্রুত পণ্য ")+(index+1)} maxLength={40} value={key.label} editable={!busy}
          onChangeText={label=>setDraft(draft.map((k,i)=>i===index?{...k,label}:k))}/>
        {index>0 && <Button title={t("Move first · ","প্রথমে নিন · ")+key.label} quiet disabled={busy}
          onPress={()=>setDraft(changeQuickKeys(draft,{action:"first",index}))}/>}
        <Button title={t("Remove · ","সরান · ")+key.label} quiet disabled={busy}
          onPress={()=>setDraft(changeQuickKeys(draft,{action:"remove",index}))}/>
      </View>)}
      {!!draft.length && <Button title={t("Save changes","পরিবর্তন সংরক্ষণ")} disabled={busy || !canSave} onPress={()=>save(draft)}/>}
    </>}
  </>;
}
