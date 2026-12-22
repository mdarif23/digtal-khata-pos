import { useState } from "react";
import { Text, View } from "react-native";
import { amount, type DeliveryZone, type SaleExtras } from "../platform/cash";
import { Button, Field, ui } from "./ui";

export function Delivery({initial,zones,bn,save,cancel}:{
  initial:SaleExtras; zones:DeliveryZone[]; bn:boolean;
  save:(value:SaleExtras)=>void; cancel:()=>void;
}) {
  const t=(en:string,bd:string)=>bn?bd:en;
  const [zone,choose]=useState(initial.delivery?.zoneId);
  const [name,recipient]=useState(initial.delivery?.name ?? "");
  const [phone,mobile]=useState(initial.delivery?.phone ?? "");
  const [address,deliver]=useState(initial.delivery?.address ?? "");
  const [instructions,note]=useState(initial.delivery?.instructions ?? "");
  const [charges,setCharges]=useState(initial.charges ?? []);
  const [label,describe]=useState("");
  const [value,price]=useState("");
  const [error,warn]=useState("");
  function add(){
    let cost=0;
    try {cost=amount(value.trim());} catch {}
    if(!label.trim() || !cost || charges.length>=20){
      warn(t("Enter a charge name and a positive amount. Limit 20.","চার্জের নাম ও সঠিক মূল্য লিখুন। সর্বোচ্চ ২০টি।"));
      return;
    }
    setCharges([...charges,{label:label.trim(),amount:cost}]);
    describe("");price("");warn("");
  }
  function apply(){
    if(label.trim() || value.trim()){
      warn(t("Add or clear the unfinished charge.","অসম্পূর্ণ চার্জ যোগ করুন বা মুছুন।"));
      return;
    }
    const number=phone.replace(/[\s()-]/g,"").replace(/^(?:\+?88)(?=01)/,"");
    if(zone && (!zones.some(z=>z.id===zone) || !name.trim() || !/^01\d{9}$/.test(number) || address.trim().length<5)){
      warn(t("Check the active zone, recipient, mobile and full address.","এলাকা, নাম, মোবাইল ও সম্পূর্ণ ঠিকানা যাচাই করুন।"));
      return;
    }
    save({
      ...(zone && {delivery:{zoneId:zone,name:name.trim(),phone:number,address:address.trim(),instructions:instructions.trim()}}),
      ...(charges.length && {charges}),
    });
  }
  return <>
    <Text style={ui.heading}>{t("Delivery and charges","ডেলিভারি ও চার্জ")}</Text>
    <Text style={ui.detail}>{t("Connected cash only. Review the final fee before collecting cash.","সংযুক্ত অবস্থায় শুধু নগদ। পেমেন্টের আগে চূড়ান্ত ফি যাচাই করুন।")}</Text>
    <Button title={t("Counter pickup","কাউন্টার থেকে সংগ্রহ")} quiet={!!zone} onPress={()=>choose(undefined)}/>
    {!zones.length && <Text style={ui.detail}>{t("No active delivery zones.","সক্রিয় ডেলিভারি এলাকা নেই।")}</Text>}
    {zones.map(z=><Button key={z.id} quiet={zone!==z.id} onPress={()=>choose(z.id)}
      title={z.name+" · "+z.storefrontName+" · "+z.rate.toFixed(2)+(z.freeThreshold==null?"":t(" · free from "," · বিনামূল্যে ")+z.freeThreshold.toFixed(2))}/>)}
    {!!zone && <>
      <Field label={t("Recipient","প্রাপকের নাম")} maxLength={100} value={name} onChangeText={recipient}/>
      <Field label={t("Mobile","মোবাইল")} keyboardType="phone-pad" maxLength={30} value={phone} onChangeText={mobile}/>
      <Field label={t("Full address","সম্পূর্ণ ঠিকানা")} maxLength={250} value={address} onChangeText={deliver}/>
      <Field label={t("Instructions (optional)","নির্দেশনা (ঐচ্ছিক)")} maxLength={250} value={instructions} onChangeText={note}/>
    </>}
    <View style={ui.card}>
      <Text style={ui.label}>{t("Additional charges after VAT","ভ্যাটের পর অতিরিক্ত চার্জ")}</Text>
      {charges.map((c,i)=><Button key={i} quiet title={t("Remove ","মুছুন ")+c.label+" · "+c.amount.toFixed(2)}
        onPress={()=>setCharges(charges.filter((_,n)=>i!==n))}/>)}
      <Field label={t("Charge name","চার্জের নাম")} value={label} maxLength={120} onChangeText={describe}/>
      <Field label={t("Amount","পরিমাণ")} keyboardType="decimal-pad" value={value} onChangeText={price}/>
      <Button quiet title={t("Add charge","চার্জ যোগ করুন")} onPress={add}/>
    </View>
    {!!error && <Text style={ui.error}>{error}</Text>}
    <Button title={t("Apply to basket","ঝুড়িতে যোগ করুন")} onPress={apply}/>
    <Button quiet title={t("Cancel","বাতিল")} onPress={cancel}/>
  </>;
}
