import { useState } from "react";
import { Text, View } from "react-native";
import { primaryPercentBps, type SalesTeam, type StaffChoice } from "@ezpos/pos-core";
import { Button, Field, ui } from "./ui";

export function SalesCredit({t,team,choice={},labels,onChange,busy}:{
  t:(en:string,bn:string)=>string; team:SalesTeam; choice?:StaffChoice|undefined;
  labels:string[]; onChange:(choice:StaffChoice)=>void; busy:boolean;
}){
  const [open,expand]=useState(team.required);
  const [perItem,showItems]=useState(false);
  const [picker,choose]=useState<string>();
  const [filter,search]=useState("");
  if(!team.people.length) return team.required ?
    <Text style={ui.error}>{t("Ask a manager to enable a salesperson for this branch.","এই শাখার জন্য বিক্রয়কর্মী নির্ধারণ করতে ম্যানেজারকে বলুন।")}</Text> : null;
  const select=(label:string,value:number|null|undefined,change:(id:number)=>void,exclude?:number)=>{
    const name=team.people.find(p=>p.userId===value)?.fullName;
    const options=team.people.filter(p=>p.userId!==exclude && (p.fullName+" #"+p.userId).toLowerCase().includes(filter.trim().toLowerCase()));
    const apply=(id:number)=>{choose(undefined);change(id);};
    return <>
      <Button quiet disabled={busy} title={label+(value?" · "+name+" #"+value:"")}
        onPress={()=>{search("");choose(picker===label?undefined:label);}}/>
      {picker===label && <>
        {team.people.length>5 && <Field label={t("Find salesperson","বিক্রয়কর্মী খুঁজুন")} value={filter}
          editable={!busy} maxLength={80} onChangeText={search}/>}
        <Button disabled={busy} quiet title={t("Clear selection","নির্বাচন সরান")} onPress={()=>apply(0)}/>
        {options.map(p=><Button key={p.userId} disabled={busy} title={p.fullName+" #"+p.userId}
          onPress={()=>apply(p.userId)}/>)}
      </>}
    </>;
  };
  const bps=primaryPercentBps(choice.primaryPercent);
  return <View style={ui.card}>
    <Button quiet disabled={busy} title={team.required?t("Salesperson required","বিক্রয়কর্মী আবশ্যক"):t("Salesperson and commission","বিক্রয়কর্মী ও কমিশন")}
      onPress={()=>expand(!open)}/>
    {open && <>
      {select(t("Sale salesperson","বিক্রয়কর্মী"),choice.primary,primary=>onChange({
        ...choice,primary,secondary:0,primaryPercent:"50",
      }))}
      {!!choice.primary && team.people.length>1 && select(t("Share commission with","কমিশন ভাগ করুন"),choice.secondary,
        secondary=>onChange({...choice,secondary,primaryPercent:"50"}),choice.primary)}
      {!!choice.secondary && <>
        <Field label={t("Primary commission %","প্রথম বিক্রয়কর্মীর কমিশন %")} editable={!busy} keyboardType="decimal-pad"
          maxLength={5} value={choice.primaryPercent??""} onChangeText={primaryPercent=>onChange({...choice,primaryPercent})}/>
        <Text style={ui.detail} accessibilityLiveRegion="polite">{bps ? t("Second share","দ্বিতীয় অংশ")+" · "+((10000-bps)/100).toFixed(2)+"%" :
          t("Enter 0.01–99.99%.","০.০১–৯৯.৯৯% লিখুন।")}</Text>
      </>}
      <Button quiet disabled={busy} title={t("Assign individual items","পণ্য অনুযায়ী বরাদ্দ")} onPress={()=>showItems(!perItem)}/>
      {perItem && <>
        <Text style={ui.detail}>{t("An item assignment replaces the sale split for that item.","পণ্যের নিজস্ব বরাদ্দ থাকলে বিক্রয়ের ভাগ প্রযোজ্য নয়।")}</Text>
        {labels.map((label,i)=><View key={i} style={{gap:8}}>
          {select(label,choice.lines?.[i],id=>onChange({...choice,lines:labels.map((_,j)=>i===j ? id||null : choice.lines?.[j]??null)}))}
        </View>)}
      </>}
    </>}
  </View>;
}
