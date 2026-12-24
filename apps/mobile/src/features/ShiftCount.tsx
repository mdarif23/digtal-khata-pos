import { useState } from "react";
import { Text, View } from "react-native";
import { countCash, type CashCount } from "@ezpos/pos-core";
import type { Shift } from "../platform/cash";
import { Button, Field, ui } from "./ui";
import { Pad } from "./Pad";

type Props = {
  bn: boolean;
  busy: boolean;
  enabled: boolean;
  values?: number[];
  shift?: Shift;
  currency: string;
  disabled?: boolean;
  submit: (amount: number, counts?: CashCount[], notes?: string) => void;
};

export function ShiftCount({bn,busy,enabled,values,shift,currency,disabled,submit}: Props) {
  const t = (en: string, bnText: string) => bn ? bnText : en;
  const [total, setTotal] = useState("");
  const [sheet, setSheet] = useState(false);
  const [quantities, setQuantities] = useState<Record<string,string>>({});
  const [notes, setNotes] = useState("");
  const [review, setReview] = useState(false);
  const notesAndCoins = values?.map(value => ({value, count: 0})) ?? [];
  const canCount = enabled && countCash(notesAndCoins) !== undefined;
  const counts = sheet ? notesAndCoins.map(({value}) => {
    const digits = (quantities[value] ?? "").trim().replace(/[০-৯]/g,c => String(c.charCodeAt(0)-0x09e6));
    return {value, count: /^\d{0,8}$/.test(digits) ? Number(digits) : NaN};
  }) : undefined;
  const manual = total || (shift ? "" : "0");
  const amount = counts ? countCash(counts) : /^\d{1,8}(\.\d{0,2})?$/.test(manual) ? Number(manual) : undefined;
  const valid = amount != null && (!sheet || Object.values(quantities).some(q => q.trim()));
  const expected = shift?.blindCount ? null : shift?.expectedCash;
  const difference = amount == null || expected == null ? null :
    (Math.round(amount * 100) - Math.round(expected * 100))/100;
  if (review && shift && amount != null) return <View style={ui.card}>
    <Text style={ui.heading}>{t("Review closing count","শেষ গণনা যাচাই করুন")}</Text>
    {counts?.filter(row=>row.count).map(row=><Text key={row.value} style={ui.detail}>
      {row.value.toFixed(2)} × {row.count}
    </Text>)}
    <Text style={ui.heading}>{t("Counted","গণনা")} · {currency} {amount.toFixed(2)}</Text>
    {difference == null ? <Text style={ui.label}>{t("Blind count","প্রত্যাশিত নগদ গোপন")}</Text> :
      <Text style={difference===0 ? ui.label : ui.error}>{t("Difference","পার্থক্য")} · {difference.toFixed(2)}</Text>}
    {enabled && <Field label={t("Closing note (optional)","শেষ গণনার মন্তব্য (ঐচ্ছিক)")}
      editable={!busy} maxLength={500} value={notes} onChangeText={setNotes}/>}
    <Button disabled={disabled || busy || !valid} title={t("Confirm closing count","হিসাব নিশ্চিত করুন")}
      onPress={()=>submit(amount,counts,notes)}/>
    <Button disabled={busy} title={t("Recount","আবার গণনা করুন")} quiet onPress={()=>setReview(false)}/>
  </View>;
  return <>
    {shift && (expected==null
      ? <Text style={ui.label}>{t("Blind count · enter the cash in the drawer.","প্রত্যাশিত নগদ গোপন · ড্রয়ারের নগদ গুনে লিখুন।")}</Text>
      : <Text style={ui.heading}>{t("Expected cash","প্রত্যাশিত নগদ")} · {expected.toFixed(2)}</Text>)}
    <Text style={ui.label}>{shift?t("Counted cash","গণনা করা নগদ"):t("Opening cash","শুরুর নগদ")} · {currency}</Text>
    {canCount && <Button quiet disabled={busy} onPress={()=>setSheet(!sheet)}
      title={sheet?t("Enter a total","মোট লিখুন"):t("Count by denomination","নোট ও কয়েন গুনুন")}/>}
    {sheet ? <>
      <Text style={ui.detail}>{t("Enter quantities. Leave unused values blank.","সংখ্যা লিখুন। অব্যবহৃত ঘর ফাঁকা রাখুন।")}</Text>
      {notesAndCoins.map(({value})=><Field key={value} editable={!busy} keyboardType="number-pad"
        value={quantities[value]??""} label={currency+" "+value.toFixed(2)}
        onChangeText={q=>setQuantities(old=>({...old,[value]:q}))}/>)}
      <Text accessibilityLiveRegion="polite" style={valid ? ui.heading : ui.error}>
        {valid ? t("Total","মোট")+" · "+amount!.toFixed(2) : t("Check note and coin counts.","নোট ও কয়েনের সংখ্যা দেখুন।")}
      </Text>
    </> : <Pad value={total} setValue={v=>{if(!busy)setTotal(v);}}/>}
    <Button disabled={busy || disabled || !valid}
      title={shift ? t("Review closing count","শেষ গণনা যাচাই করুন"):t("Open register","রেজিস্টার খুলুন")}
      onPress={()=>{if(valid && !busy) shift ? setReview(true) : submit(amount!,counts);}}/>
  </>;
}
