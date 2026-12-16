import { useState } from "react";
import { Text, View } from "react-native";
import { basketQuantity, trackedRow, type Variant, type Row, type TrackingChoice } from "../platform/cash";
import { Button, Field, ui } from "./ui";

type Page={items:TrackingChoice[];more:boolean};
type Props={
  product:Variant; original?:Row; first:Page; bn:boolean; busy:boolean;
  search:(q:string,after:number)=>Promise<Page>;
  run:(work:()=>Promise<void>)=>Promise<void>;
  done:(row?:Row|null)=>void;
};
export function Tracking({product,original,first,bn,busy,search,run,done}:Props){
  const t=(en:string,b:string)=>bn?b:en;
  const serial=product.tracking==="serial";
  const [page,setPage]=useState(first);
  const [query,setQuery]=useState("");
  const [term,setTerm]=useState("");
  const [quantity,setQuantity]=useState(String(original?.quantity??1));
  const [selected,setSelected]=useState(original?.serialNumbers??[]);
  const [lot,setLot]=useState(first.items.find(r=>r.id===original?.batchId));
  const n=basketQuantity(quantity);
  function find(more=false){
    void run(async()=>{
      const text=more?term:query.trim();
      const next=await search(text,more?page.items[page.items.length-1].id:0);
      setTerm(text);
      setPage({...next,items:more?[...page.items,...next.items]:next.items});
    });
  }
  return <>
    <Text style={ui.heading}>{product.name} · {product.sku}</Text>
    <Text style={ui.detail}>{t("Connected cash only. Check the label before payment.","শুধু অনলাইন নগদ। পেমেন্টের আগে লেবেল মিলিয়ে নিন।")}</Text>
    <Button title={t("Back","ফিরুন")} quiet disabled={busy} onPress={()=>done()}/>
    <View style={ui.card}>
      {serial ? <>
        <Text style={ui.label}>{t("Selected serials","নির্বাচিত সিরিয়াল")} · {selected.length}/100</Text>
        <View style={ui.wrap}>{selected.map(s=><Button key={s} title={s+" ×"} quiet disabled={busy}
          onPress={()=>setSelected(old=>old.filter(v=>v!==s))}/>)}</View>
      </> : <>
        <Text style={ui.label}>{lot ? lot.batch+" · #"+lot.batchId+" · "+lot.available+" "+product.unit : t("Choose a batch below","নিচে ব্যাচ বাছুন")}</Text>
        <Field label={t("Quantity","পরিমাণ")} keyboardType="number-pad" value={quantity} onChangeText={setQuantity} selectTextOnFocus/>
      </>}
      <Button title={t("Apply selection","নির্বাচন রাখুন")} disabled={busy || (serial?!selected.length:!lot||!n||n>lot.available)}
        onPress={()=>run(async()=>done(trackedRow(product,selected,serial?undefined:lot,n??1)))}/>
      {original && <Button quiet title={t("Remove item","পণ্য মুছুন")} disabled={busy} onPress={()=>done(null)}/>}
    </View>
    <Field label={serial?t("Serial number","সিরিয়াল নম্বর"):t("Batch number","ব্যাচ নম্বর")}
      maxLength={100} value={query} onChangeText={setQuery} onSubmitEditing={()=>find()}/>
    <Button quiet title={t("Search stock","মজুত খুঁজুন")} disabled={busy} onPress={()=>find()}/>
    {!page.items.length && <Text style={ui.label}>{t("No eligible stock found.","বিক্রয়যোগ্য মজুত নেই।")}</Text>}
    {page.items.map(i=>{
      const chosen=serial?selected.includes(i.code):lot?.id===i.id;
      return <Button key={i.id} quiet={!chosen} disabled={busy || (serial && !chosen && selected.length>=100)}
        title={(chosen?"✓ ":"")+i.code+" · "+(serial?i.batch:"#"+i.batchId+" · "+i.available+" "+product.unit)+(i.expiry?" · "+i.expiry:"")}
        onPress={()=>serial?setSelected(old=>old.includes(i.code)?old.filter(n=>n!==i.code):[...old,i.code]):setLot(i)}/>;
    })}
    {page.more && <Button title={t("Load more","আরও দেখুন")} quiet disabled={busy} onPress={()=>find(true)}/>}
  </>;
}
