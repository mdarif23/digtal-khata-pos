import { useTranslation } from "react-i18next";
import { primaryPercentBps, type SalesTeam, type StaffChoice } from "@ezpos/pos-core";

export function SalesCredit({team, choice={}, labels, onChange, disabled}: {
  team:SalesTeam; choice?:StaffChoice|undefined; labels:string[];
  onChange:(choice:StaffChoice)=>void; disabled:boolean;
}){
  const {i18n}=useTranslation();
  const t=(en:string,bn:string)=>i18n?.language?.startsWith("bn")?bn:en;
  if(!team.people.length) return team.required ?
    <p role="alert">{t("Ask a manager to enable a salesperson for this branch.","এই শাখার জন্য বিক্রয়কর্মী নির্ধারণ করতে ম্যানেজারকে বলুন।")}</p> : null;
  const select=(label:string,value:number|null|undefined,change:(id:number)=>void,exclude?:number,perLine=false)=>
    <label className="grid gap-1 text-sm">{label}
      <select className="w-full min-w-0 rounded-md border bg-background p-2" value={value??0}
        onChange={event=>change(Number(event.target.value))}>
        <option value={0}>{perLine?t("Use sale assignment","বিক্রয়ের বরাদ্দ ব্যবহার করুন"):t("Not selected","নির্বাচিত নয়")}</option>
        {team.people.filter(p=>p.userId!==exclude).map(p=>
          <option key={p.userId} value={p.userId}>{p.fullName} #{p.userId}</option>)}
      </select>
    </label>;
  const bps=primaryPercentBps(choice.primaryPercent);
  return <fieldset disabled={disabled} className="min-w-0 rounded-lg border p-3">
    <details open={team.required || !!choice.primary || !!choice.lines?.some(Boolean) || undefined}>
      <summary className="cursor-pointer text-sm font-semibold">
        {team.required?t("Salesperson required","বিক্রয়কর্মী আবশ্যক"):t("Salesperson and commission","বিক্রয়কর্মী ও কমিশন")}
      </summary>
      <div className="mt-3 grid gap-3">
        {select(t("Sale salesperson","বিক্রয়কর্মী"),choice.primary,primary=>onChange({
          ...choice, primary, secondary:0, primaryPercent:"50",
        }))}
        {!!choice.primary && team.people.length>1 && select(t("Share commission with","কমিশন ভাগ করুন"),choice.secondary,
          secondary=>onChange({...choice,secondary,primaryPercent:"50"}),choice.primary)}
        {!!choice.secondary && <>
          <label className="text-sm">{t("Primary commission %","প্রথম বিক্রয়কর্মীর কমিশন %")}
            <input className="block rounded-md border p-2" inputMode="decimal" maxLength={5}
              value={choice.primaryPercent??""} onChange={e=>onChange({...choice,primaryPercent:e.target.value})}/>
          </label>
          <p className="text-sm" aria-live="polite">{bps ? t("Second share","দ্বিতীয় অংশ")+" · "+((10000-bps)/100).toFixed(2)+"%" :
            t("Enter 0.01–99.99%.","০.০১–৯৯.৯৯% লিখুন।")}</p>
        </>}
        <details>
          <summary className="cursor-pointer text-sm">{t("Assign individual items","পণ্য অনুযায়ী বরাদ্দ")}</summary>
          <p className="my-2 text-sm">{t("An item assignment replaces the sale split for that item.","পণ্যের নিজস্ব বরাদ্দ থাকলে বিক্রয়ের ভাগ প্রযোজ্য নয়।")}</p>
          {labels.map((label,i)=><div key={i} className="mb-2">
            {select(label,choice.lines?.[i],id=>onChange({...choice,
              lines:labels.map((_,j)=>i===j ? id||null : choice.lines?.[j]??null),
            }),undefined,true)}
          </div>)}
        </details>
      </div>
    </details>
  </fieldset>;
}
