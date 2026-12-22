import { useState } from "react";
import { Text, View } from "react-native";
import { editBasket, reviewBasket, type BasketPricing, type DiscountDraft } from "@ezpos/pos-core";
import { hasTracking, type Row } from "../platform/cash";
import { ui, Field, Button } from "./ui";

type Props = {
  rows: Row[]; pricing:BasketPricing; bn:boolean; allowed:boolean;
  apply:(rows:Row[],pricing:BasketPricing)=>void; cancel:()=>void;
};

export function BasketEditor({rows,pricing,bn,allowed,apply,cancel}:Props) {
  const [draft,set]=useState(()=>editBasket(rows,pricing.discount,pricing.couponCode));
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
      const result=reviewBasket(draft,allowed);
      const next=rows.flatMap((row,index)=>{
        const line=result.lines[index];
        const {discount:old,...rest}=row;
        return line?[{...rest,...line}]:[];
      });
      apply(next,result.pricing);
    } catch(e){
      fail(bn?"পরিমাণ ও ছাড় যাচাই করুন। কুপন এবং ঝুড়ির ছাড় একসাথে ব্যবহার করা যাবে না।":
        e instanceof Error?e.message:"Check the basket.");
    }
  }
  return <>
    <Text style={ui.heading}>{t("Edit basket","ঝুড়ি সম্পাদনা")}</Text>
    <Text style={ui.detail}>{t("Tap % to switch to a fixed discount. Review prices before payment.","নির্দিষ্ট ছাড়ের জন্য % চাপুন। পেমেন্টের আগে মূল্য যাচাই করুন।")}</Text>
    {rows.map((row,i)=>{
      const line=draft.lines[i]!;
      return <View key={i} style={ui.card}>
        <Text style={ui.label}>{row.name} · {row.unit.label}</Text>
        {!line.remove && <>
          {hasTracking(row)?<Text style={ui.detail}>{row.quantity} · {t("Edit in stock picker","স্টক থেকে পরিবর্তন করুন")}</Text>:
            <Field label={t("Quantity","পরিমাণ")} keyboardType="numeric" value={line.quantity} onChangeText={quantity=>change(i,{quantity})}/>}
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
