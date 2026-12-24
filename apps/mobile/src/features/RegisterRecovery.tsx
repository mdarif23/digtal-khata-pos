import { useEffect, useState } from "react";
import { AppState, Text, View } from "react-native";
import { stockAge } from "@ezpos/pos-core";
import type { Slot } from "../platform/allowances";
import type { Reader } from "../platform/client";
import type { Status } from "../platform/cash";
import { Button, ui } from "./ui";

type Register = NonNullable<Reader["register"]>;
export function waitingOn(api: Register) {
  return {
    cash: !!api.pending(),
    register: !!api.operations.read().pending,
    trade: !!api.trade.read().pending,
    counter: !!api.counter.read().pending,
    office: !!api.office.read().pending,
    stock: !!api.stock.read().pending,
  };
}

type Activity = ReturnType<typeof waitingOn>;
export function PendingSummary({bn, activity, slots, blockers}: {
  bn: boolean;
  activity?: Activity;
  slots: Slot[];
  blockers?: Status["blockers"];
}) {
  const t = (en:string,local:string) => bn ? local : en;
  const reserved = slots.filter(s=>s.state==="ready").length;
  const queued = slots.filter(s=>s.state!=="ready" && s.state!=="confirmed" && s.state!=="released").length;
  const local = activity ? [
    activity.cash && t("Cash payment","নগদ পেমেন্ট"),
    activity.trade && t("Payments and returns","পেমেন্ট ও ফেরত"),
    activity.register && t("Shift or cash movement","শিফট বা নগদ লেনদেন"),
    activity.office && t("Orders and expenses","অর্ডার ও খরচ"),
    activity.stock && t("Stock changes","মজুত পরিবর্তন"),
    activity.counter && t("Windows counter","উইন্ডোজ কাউন্টার"),
  ].filter(Boolean) : [];
  const remote = !!(blockers?.offline || blockers?.payments);
  if (!local.length && !reserved && !queued && !remote) return null;
  return <View style={ui.card} accessibilityLiveRegion="polite">
    <Text style={ui.heading}>{t("Pending activity","অসমাপ্ত কাজ")}</Text>
    {!!local.length && <Text style={ui.label}>{local.join(" · ")}</Text>}
    {(!!queued || !!reserved) && <Text style={ui.detail}>
      {t("Offline sync","অফলাইন সিঙ্ক")} · {queued} · {t("Unused reservations","অব্যবহৃত বরাদ্দ")} · {reserved}
    </Text>}
    {remote && <Text style={ui.detail}>
      {t("Server check (may include this phone)","সার্ভারের হিসাব (এই ফোনও অন্তর্ভুক্ত হতে পারে)")}{"\n"}
      {t("Offline baskets","অফলাইন ঝুড়ি")} · {blockers!.offline} · {t("Payments","পেমেন্ট")} · {blockers!.payments}
    </Text>}
    <Text style={ui.error}>{t(
      "Check original payments and reconcile reservations before closing. Do not collect twice.",
      "শিফট বন্ধের আগে পেমেন্ট ও বরাদ্দ মেলান। দুবার টাকা নেবেন না।")}</Text>
  </View>;
}

export function StockRefresh({bn,checked,busy,refresh}: {
  bn: boolean; checked?: number; busy: boolean; refresh: ()=>void;
}) {
  const [,tick] = useState(0);
  useEffect(()=>{
    const change=()=>tick(value=>value+1);
    const timer=setInterval(change,15000);
    const sub=AppState.addEventListener("change",change);
    return ()=>{ clearInterval(timer); sub.remove(); };
  },[]);
  const t = (en:string,local:string) => bn ? local : en;
  const age=stockAge(checked);
  return <View style={{gap:6}}>
    {checked && age!=="unknown" ? <Text style={ui.detail}>
      {t("Stock checked","মজুত যাচাই")} · {new Date(checked).toLocaleString()}
    </Text> : null}
    {age!=="fresh" && !busy && <Text style={ui.error} accessibilityLiveRegion="polite">{t(
      "Stock may have changed. Refresh before relying on quantities.",
      "মজুত পরিবর্তন হতে পারে। পরিমাণ যাচাই করতে হালনাগাদ করুন।")}</Text>}
    <Button title={t("Refresh stock","মজুত হালনাগাদ")} quiet disabled={busy} onPress={refresh}/>
  </View>;
}
