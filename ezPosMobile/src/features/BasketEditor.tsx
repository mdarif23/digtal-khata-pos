import { useState } from "react";
import { Text, View } from "react-native";
import { editBasket, reviewBasket, type BasketPricing, type DiscountDraft } from "@ezpos/pos-core";
import { hasTracking, type Row } from "../platform/cash";
import { ui, Field, Button } from "./ui";

type Props = {
  rows: Row[]; pricing:BasketPricing; bn:boolean; allowed:boolean; canOverride:boolean;
  apply:(rows:Row[],pricing:BasketPricing)=>void; cancel:()=>void;
};

export function BasketEditor({rows,pricing,bn,allowed,canOverride,apply,cancel}:Props) {
  const [draft,set]=useState(()=>editBasket(rows,pricing.discount,pricing.couponCode));
  const [prices,setPrices]=useState(()=>rows.map(r=>({
    value:r.priceOverride ? String(r.priceOverride.unitPrice) : "", reason:r.priceOverride?.reason ?? "",
  })));
  const editPrice=(index:number,patch:{value?:string;reason?:string})=>
    setPrices(old=>old.map((p,i)=>i===index ? {...p,...patch} : p));
  const [error,fail]=useState("");
  const t=(en:string,local:string)=>bn?local:en;
  const change=(index:number,patch:Partial<typeof draft.lines[number]>)=>
    set({...draft,lines:draft.lines.map((line,i)=>i===index?{...line,...patch}:line)});
  const reduction=(label:string,d:DiscountDraft,update:(d:DiscountDraft)=>void)=>allowed && (
    <View style={ui.row}>
      <View style={{flex:1}}>
        <Field label={label} value={d.value} placeholder="0" keyboardType="decimal-pad"
          onChangeText={value=>update({...d,value})}/>
      </View>
      <Button title={d.type==="fixed"?t("Fixed","নির্দিষ্ট"):"%"} quiet
        onPress={()=>update({...d,type:d.type==="fixed"?"percentage":"fixed"})}/>
    </View>
  );
  function save(){
    try {
      const result=reviewBasket(draft,allowed,rows.map(r=>!!r.soldByWeight && r.unit.id===null && !hasTracking(r)));
      const next=rows.flatMap((row,index)=>{
        const line=result.lines[index];
        if(!line)return [];
        const {discount:old,priceOverride,...rest}=row;
        const p=prices[index]!;
        const value=p.value.trim().replace(/[০-৯]/g,c=>String(c.charCodeAt(0)-0x09e6));
        if(!value && !p.reason.trim())return [{...rest,...line}];
        if(!canOverride || !/^\d{1,8}(\.\d{1,2})?$/.test(value) || Number(value)<=0 || !p.reason.trim())
          throw Error("Enter a positive unit price and a reason, or reset the price.");
        return [{...rest,...line,priceOverride:{unitPrice:Number(value),reason:p.reason.trim()}}];
      });
      apply(next,result.pricing);
    } catch(e){
      fail(bn?"পরিমাণ, মূল্য, কারণ ও ছাড় যাচাই করুন। কুপন এবং ঝুড়ির ছাড় একসাথে ব্যবহার করা যাবে না।":
        e instanceof Error?e.message:"Check the basket.");
    }
  }
  return <>
    <Text style={ui.heading}>{t("Edit basket","ঝুড়ি সম্পাদনা")}</Text>
    <Text style={ui.detail}>{t("Tap % to switch to a fixed discount. Review prices before payment.","নির্দিষ্ট ছাড়ের জন্য % চাপুন। পেমেন্টের আগে মূল্য যাচাই করুন।")}</Text>
    {rows.map((row,i)=>{
      const line=draft.lines[i]!;
      return <View key={i} style={ui.card}>
        <Text style={ui.label}>{row.name} · {row.unit.label}{row.unit.id ? " × "+row.unit.factor : ""}</Text>
        {!line.remove && <>
          {hasTracking(row)?<Text style={ui.detail}>{row.quantity} · {t("Edit in stock picker","স্টক থেকে পরিবর্তন করুন")}</Text>:
            <Field label={t("Quantity","পরিমাণ")} keyboardType={row.soldByWeight?"decimal-pad":"numeric"} value={line.quantity} onChangeText={quantity=>change(i,{quantity})}/>}
          {row.soldByWeight && <Text style={ui.detail}>{t("Weight · up to three decimals","ওজন · দশমিকের পর তিন ঘর পর্যন্ত")} · {row.unit.label}</Text>}
          {canOverride && <>
            <Field label={row.unit.id ? t("Override package price","প্যাকেটের মূল্য পরিবর্তন")+" / "+row.unit.label : t("Override unit price (optional)","একক মূল্য পরিবর্তন (ঐচ্ছিক)")} keyboardType="decimal-pad"
              value={prices[i]!.value} onChangeText={value=>editPrice(i,{value})}/>
            {!!(prices[i]!.value || prices[i]!.reason) && <>
              <Field label={t("Reason for price change","মূল্য পরিবর্তনের কারণ")} maxLength={300}
                value={prices[i]!.reason} onChangeText={reason=>editPrice(i,{reason})}/>
              <Button quiet title={t("Reset to list price","তালিকা মূল্য ব্যবহার করুন")} onPress={()=>editPrice(i,{value:"",reason:""})}/>
            </>}
          </>}
          {reduction(t("Line discount","পণ্যের ছাড়"),line.reduction,reduction=>change(i,{reduction}))}
        </>}
        <Button title={line.remove?t("Undo removal","ফিরিয়ে আনুন"):t("Remove","মুছুন")} quiet onPress={()=>change(i,{remove:!line.remove})}/>
      </View>;
    })}
    {reduction(t("Basket discount","ঝুড়ির ছাড়"),draft.reduction,reduction=>set({...draft,reduction}))}
    <Field label={t("Coupon code","কুপন কোড")} maxLength={60} autoCapitalize="characters"
      value={draft.coupon} onChangeText={coupon=>set({...draft,coupon})}/>
    {error?<Text style={ui.error}>{error}</Text>:null}
    <Button title={t("Apply basket edits","পরিবর্তন সংরক্ষণ")} onPress={save}/>
    <Button title={t("Cancel","বাতিল")} quiet onPress={cancel}/>
  </>;
}
