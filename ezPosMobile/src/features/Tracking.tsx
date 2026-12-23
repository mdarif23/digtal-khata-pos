import { useState } from "react";
import { Text, View } from "react-native";
import { basketQuantity, scannedUnit, trackedRow, type Variant, type Row, type TrackingChoice } from "../platform/cash";
import { Button, Field, ui } from "./ui";

type Page={items:TrackingChoice[];more:boolean};
type Props={
  product:Variant; original?:Row; first:Page; bn:boolean; busy:boolean;
  search:(q:string,after:number)=>Promise<Page>;
  run:(work:()=>Promise<void>)=>Promise<void>;
  scannerPanel:(onRead:(data:string)=>Promise<void>)=>import("react").ReactNode;
  done:(row?:Row|null)=>void;
};
export function Tracking({product,original,first,bn,busy,search,run,done,scannerPanel}:Props){
  const t=(en:string,b:string)=>bn?b:en;
  const serial=product.tracking==="serial";
  const [page,setPage]=useState(first);
  const [query,setQuery]=useState("");
  const [term,setTerm]=useState("");
  const [quantity,setQuantity]=useState(String(original?.quantity??1));
  const [selected,setSelected]=useState(original?.serialNumbers??[]);
  const [lot,setLot]=useState(first.items.find(r=>r.id===original?.batchId));
  const n=basketQuantity(quantity);
  const [unit,setUnit]=useState(scannedUnit(product) ?? original?.unit ?? {id:null,label:product.unit,factor:1});
  const pieces=serial?selected.length:(n??0)*unit.factor;
  const incomplete=serial ? !pieces || pieces%unit.factor!==0 : !lot || !n || pieces>lot.available;
  async function find(text=query.trim(),more=false){
      if(!more){
        setLot(undefined);
        setPage({items:[],more:false});
      }
      const next=await search(text,more?page.items[page.items.length-1].id:0);
      setTerm(text);
      setPage({...next,items:more?[...page.items,...next.items]:next.items});
  }
  return <>
    <Text style={ui.heading}>{product.name} · {product.sku}</Text>
    <Text style={ui.detail}>{t("Stay connected. Check the label before payment.","অনলাইনে থাকুন। পেমেন্টের আগে লেবেল মিলিয়ে নিন।")}</Text>
    <Button title={t("Back","ফিরুন")} quiet disabled={busy} onPress={()=>done()}/>
    {!product.scan && product.packs.length>0 && <View style={ui.wrap}>
      {[{id:null,label:product.unit,factor:1},...product.packs].map(p=>
        <Button key={p.id??"base"} title={p.label+(p.id?" × "+p.factor:"")} quiet={p.id!==unit.id}
          disabled={busy || (serial && p.factor>100)} onPress={()=>setUnit(p)}/>)}
    </View>}
    {unit.id && <Text style={ui.detail}>{unit.label+" × "+unit.factor+" · "+pieces+" "+product.unit}
      {serial && pieces%unit.factor!==0 ? " · "+t("Select complete packs","পুরো প্যাকেট নির্বাচন করুন") : ""}</Text>}
    <View style={ui.card}>
      {serial ? <>
        <Text style={ui.label}>{t("Selected serials","নির্বাচিত সিরিয়াল")} · {selected.length}/100</Text>
        <View style={ui.wrap}>{selected.map(s=><Button key={s} title={s+" ×"} quiet disabled={busy}
          onPress={()=>setSelected(old=>old.filter(v=>v!==s))}/>)}</View>
      </> : <>
        <Text style={ui.label}>{lot ? lot.batch+" · #"+lot.batchId+" · "+lot.available+" "+product.unit : t("Choose a batch below","নিচে ব্যাচ বাছুন")}</Text>
        <Field label={t("Quantity","পরিমাণ")} keyboardType="number-pad" value={quantity} onChangeText={setQuantity} selectTextOnFocus/>
      </>}
      <Button title={t("Apply selection","নির্বাচন রাখুন")} disabled={busy || incomplete}
        onPress={()=>run(async()=>done(trackedRow(product,selected,serial?undefined:lot,n??1,unit)))}/>
      {original && <Button quiet title={t("Remove item","পণ্য মুছুন")} disabled={busy} onPress={()=>done(null)}/>}
    </View>
    {!serial && <Text style={ui.detail}>{t("Earliest expiry first. For restricted stock scan the EZB batch label.","আগে মেয়াদ শেষ হবে এমন ব্যাচ প্রথমে। প্রয়োজনে EZB ব্যাচ লেবেল স্ক্যান করুন।")}</Text>}
    {scannerPanel(async data=>{ setQuery(data); await find(data.trim()); })}
    <Field label={serial?t("Serial number","সিরিয়াল নম্বর"):t("Batch number","ব্যাচ নম্বর")}
      maxLength={100} value={query} onChangeText={setQuery} onSubmitEditing={()=>run(()=>find())}/>
    <Button quiet title={t("Search stock","মজুত খুঁজুন")} disabled={busy} onPress={()=>run(()=>find())}/>
    {!page.items.length && <Text style={ui.label}>{t("No eligible stock found.","বিক্রয়যোগ্য মজুত নেই।")}</Text>}
    {page.items.map(i=>{
      const chosen=serial?selected.includes(i.code):lot?.id===i.id;
      return <Button key={i.id} quiet={!chosen} disabled={busy || (serial && !chosen && selected.length>=100)}
        title={(chosen?"✓ ":"")+i.code+" · "+(serial?i.batch:"#"+i.batchId+" · "+i.available+" "+product.unit)+(i.expiry?" · "+i.expiry:"")+(i.expiringSoon?" · "+t("Expires soon","শীঘ্রই মেয়াদ শেষ"):"")+(i.batchScan?" · "+t("Label verified","লেবেল যাচাই হয়েছে"):"")}
        onPress={()=>serial?setSelected(old=>old.includes(i.code)?old.filter(n=>n!==i.code):[...old,i.code]):setLot(i)}/>;
    })}
    {page.more && <Button title={t("Load more","আরও দেখুন")} quiet disabled={busy} onPress={()=>run(()=>find(term,true))}/>}
  </>;
}
