"use client";
import { useState } from "react";
import type { PaymentMethodRow } from "@/lib/api/online-store";
import { useBn } from "../locale";
export type Branch={id:number;name:string;locationType:string};
type Rule={id:number;open:string;cutoff:string;capacity:number};
export type CodPolicy = {
 pickupBranches:Rule[];
 serviceLanguage:string; serviceChannels:string[];
  confirmation: "automatic" | "manual" | "threshold";
  confirmMinutes: number;
  confirmThreshold?: number;
  pickupHours: string;
  pickupInstructions: string;
  preparationMinutes: number;
  holdHours: number;
  readyHours: number;
};
export function OrderPolicy({
  method,
  busy,
  save,
  branch,branches=[],
}: {
  method?: PaymentMethodRow;
  busy: boolean;
  save: (policy: CodPolicy) => Promise<void>;
  branch?: string;branches?:Branch[];
}) {
  const bn = useBn();
  const config = method?.config ?? {};
  const rules=(config.pickupBranches??[]) as Rule[];
  const [mode, setMode] = useState(String(config.confirmation ?? "automatic"));
  const fields = [
    ["confirmMinutes", "Confirm within (minutes)", "নিশ্চিত করার সময় (মিনিট)", 5, 1440, 30],
    ["confirmThreshold", "Manual from order total (৳)", "এই মূল্য থেকে যাচাই (৳)", 1, 10000000, 1000],
    ["preparationMinutes", "Preparation (minutes)", "প্রস্তুতির সময় (মিনিট)", 0, 1440, 30],
    ["holdHours", "Initial reservation (hours)", "প্রাথমিক সংরক্ষণ (ঘণ্টা)", 1, 168, 24],
    ["readyHours", "Hold once ready (hours)", "প্রস্তুত হলে সংরক্ষণ (ঘণ্টা)", 1, 168, 48],
  ] as const;
  return (
    <form
      className="mt-4 rounded-lg bg-slate-50 p-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void save({
          serviceChannels:data.getAll("serviceChannels").map(String),
          serviceLanguage:String(data.get("serviceLanguage")),
          pickupBranches:data.getAll("pickup").map(Number).map(id=>({id,open:String(data.get("open"+id)),cutoff:String(data.get("cutoff"+id)),capacity:Number(data.get("capacity"+id))})),
          confirmation: mode as CodPolicy["confirmation"],
          confirmMinutes: Number(data.get("confirmMinutes")),
          ...(mode === "threshold" ? { confirmThreshold: Number(data.get("confirmThreshold")) } : {}),
          pickupHours: String(data.get("pickupHours")),
          pickupInstructions: String(data.get("pickupInstructions")),
          preparationMinutes: Number(data.get("preparationMinutes")),
          holdHours: Number(data.get("holdHours")),
          readyHours: Number(data.get("readyHours")),
        });
      }}
    >
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label className="sm:col-span-2">
          {bn ? "ক্যাশ অন ডেলিভারি অনুমোদন" : "Cash on delivery acceptance"}
          <select
            className="block w-full rounded border p-2"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
          >
            <option value="automatic">{bn ? "স্বয়ংক্রিয়" : "Automatic"}</option>
            <option value="manual">{bn ? "কর্মীর অনুমোদন" : "Staff confirmation"}</option>
            <option value="threshold">
              {bn ? "অর্ডারের মূল্য অনুযায়ী" : "Staff confirmation above a threshold"}
            </option>
          </select>
        </label>
        {mode !== "automatic" && (
          <p className="sm:col-span-2">
            {bn
              ? "সময় শেষ হলে অর্ডার বাতিল হবে।"
              : "Stock is reserved until staff accept or reject the order. Unconfirmed orders expire automatically."}
          </p>
        )}
        <p className="sm:col-span-2 font-medium">
          {bn ? "সংগ্রহের শাখা" : "Default pickup branch"} ·{" "}
          {branch || (bn ? "সক্রিয় দোকান নেই" : "No active store")}
        </p>
        <section className="sm:col-span-2 space-y-3">
          <h3 className="font-semibold">Pickup branches · Bangladesh time</h3>
          <p>Select branches to restrict pickup. With none selected, the default store accepts pickups without a cutoff. Capacity counts active reservations.</p>
          {branches.filter(b=>b.locationType==="store").map(b=>{
           const r=rules.find(v=>v.id===b.id);
           return <div key={b.id} className="flex flex-wrap gap-3 items-end border-b pb-2"><label><input type="checkbox" name="pickup" value={b.id} defaultChecked={!!r}/> {b.name}</label>
           <label>Open <input type="time" required name={"open"+b.id} defaultValue={r?.open??"09:00"}/></label>
           <label>Cutoff <input type="time" required name={"cutoff"+b.id} defaultValue={r?.cutoff??"19:00"}/></label>
           <label>Capacity <input type="number" className="w-20 rounded border p-1" required min="1" max="10000" name={"capacity"+b.id} defaultValue={r?.capacity??30}/></label></div>
          })}
          <h3 className="font-semibold">Service updates</h3>
          <p>Uses POS communication providers and transactional preferences. Leave channels unchecked to disable.</p>
          <div className="flex flex-wrap gap-4">{["sms","email","whatsapp"].map(ch=><label key={ch}><input name="serviceChannels" type="checkbox" value={ch} defaultChecked={(config.serviceChannels as string[]|undefined)?.includes(ch)}/> {ch}</label>)}
          <select name="serviceLanguage" aria-label="Message language" defaultValue={String(config.serviceLanguage??"en")}><option value="en">English</option><option value="bn">বাংলা</option></select></div>
        </section>
        {fields.map(([key, en, local, min, max, fallback]) => (
          <label
            key={key}
            hidden={
              (key === "confirmThreshold" && mode !== "threshold") ||
              (key === "confirmMinutes" && mode === "automatic")
            }
          >
            {bn ? local : en}
            <input
              type="number"
              className="block w-full rounded border p-2"
              name={key}
              min={min}
              max={max}
              required
              defaultValue={Number(config[key] ?? fallback)}
            />
          </label>
        ))}
        <label>
          {bn ? "দোকান খোলার সময়" : "Pickup hours"}
          <input
            className="block w-full rounded border p-2"
            name="pickupHours"
            maxLength={160}
            defaultValue={String(config.pickupHours ?? "")}
          />
        </label>
        <label className="sm:col-span-2">
          {bn ? "সংগ্রহের নির্দেশনা" : "Pickup instructions"}
          <textarea
            className="block w-full rounded border p-2"
            name="pickupInstructions"
            maxLength={500}
            defaultValue={String(config.pickupInstructions ?? "")}
          />
        </label>
        <button className="rounded bg-slate-900 p-2 text-white" type="submit">
          {bn ? "সেটিংস সংরক্ষণ" : "Save order policy"}
        </button>
      </fieldset>
    </form>
  );
}
