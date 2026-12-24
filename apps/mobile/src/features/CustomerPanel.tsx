import { Text, View } from "react-native";
import { Button, ui } from "./ui";
import type { Customer, CustomerDetails } from "../platform/cash";

type Props = {
  customer: Customer;
  data: CustomerDetails;
  currency: string;
  bn: boolean;
  busy: boolean;
  back: () => void;
  refresh: (before?:number) => void;
  buy: (id:number) => void;
  offers: (id:number)=>void;
};

export function CustomerPanel({customer,data,currency,bn,busy,back,refresh,buy,offers}:Props) {
  const t=(en:string, local:string)=>bn?local:en;
  const amount=(n:number)=>currency+" "+Number(n).toFixed(2);
  return <>
    <Text style={ui.heading}>{customer.name} · {customer.suffix || "#"+customer.id}</Text>
    <Button title={t("Back to basket","ঝুড়িতে ফিরুন")} disabled={busy} quiet onPress={back}/>
    {(data.credit || data.storeCredit!==null || data.points!==null) &&
      <View style={ui.card}>
        <Text style={ui.label}>{t("Customer balances","গ্রাহকের ব্যালেন্স")}</Text>
        {data.credit && <>
          <Text style={ui.detail}>{t("Outstanding","বকেয়া")} · {amount(data.credit.outstanding)}</Text>
          {data.credit.creditLimit!==null && <Text style={ui.detail}>{t("Credit limit","বাকির সীমা")} · {amount(data.credit.creditLimit)}</Text>}
          {data.credit.available!==null && <Text style={ui.detail}>{t("Available credit","বাকি নেওয়ার সুযোগ")} · {amount(data.credit.available)}</Text>}
        </>}
        {data.storeCredit!==null && <Text style={ui.detail}>{t("Store credit","স্টোর ক্রেডিট")} · {amount(data.storeCredit)}</Text>}
        {data.points!==null && <Text style={ui.detail}>{t("Loyalty points","লয়্যালটি পয়েন্ট")} · {data.points}</Text>}
      </View>}
    <Text style={ui.heading}>{t("Buy again","আবার কিনুন")}</Text>
    {data.products===null ? <Text style={ui.detail}>{t("Purchase suggestions unavailable.","কেনাকাটার পরামর্শ পাওয়া যাচ্ছে না।")}</Text> :
      !data.products.length ? <Text style={ui.detail}>{t("No eligible purchases at this branch.","এই শাখায় আবার কেনার মতো পণ্য নেই।")}</Text> :
      <Text style={ui.detail}>{t("Add one unit or choose a batch. Review current prices before payment.","একটি পণ্য যোগ করুন বা ব্যাচ বাছুন। পেমেন্টের আগে বর্তমান দাম দেখুন।")}</Text>}
    {data.products?.map(p=><View key={p.variantId} style={ui.card}>
      <Text style={ui.label}>{p.name} · {p.sku || "#"+p.variantId}</Text>
      <Text style={ui.detail}>{t("Previous purchases","আগের কেনাকাটা")} · {p.purchases}</Text>
      <Button title={t("Add to basket","ঝুড়িতে যোগ করুন")} disabled={busy} onPress={()=>buy(p.variantId)}/>
    </View>)}
    {data.suggestedBundles?.map(o=><View key={o.id} style={ui.card}>
      <Text style={ui.label}>{t("Matching offer","পছন্দের অফার")} · {o.name}</Text>
      <Text style={ui.detail}>{t("Bought before","আগে কিনেছেন")} · {o.matches.join(", ")}</Text>
      <Button title={t("Review bundle","বান্ডেল দেখুন")} disabled={busy} onPress={()=>offers(o.id)}/>
    </View>)}
    {data.history && <>
      <Text style={ui.heading}>{t("Transaction history · This branch","লেনদেনের ইতিহাস · এই শাখা")}</Text>
      {!data.history.entries.length && <Text style={ui.detail}>{t("No counter sales found.","কাউন্টারে কোনো বিক্রয় নেই।")}</Text>}
      {data.history.entries.map(row=><View key={row.id} style={ui.card}>
        <Text selectable style={ui.label}>{row.invoice} · {row.status}{row.delivery && t(" · Delivery"," · ডেলিভারি")}</Text>
        <Text style={ui.detail}>{row.date} · {t("Total","মোট")} {amount(row.total)}</Text>
        {row.payments.map((p,i)=><Text key={i} style={ui.detail}>
          {p.method==="store_credit"?t("Store credit","স্টোর ক্রেডিট"):
           p.method==="loyalty_points"?t("Loyalty points","লয়্যালটি পয়েন্ট"):
           p.method==="cash"?t("Cash","নগদ"):p.method.replaceAll("_"," ")} · {amount(p.amount)}
        </Text>)}
        {row.due>0 && <Text style={ui.detail}>{t("Due","বকেয়া")} {amount(row.due)}</Text>}
        {row.refunded>0 && <Text style={ui.detail}>{t("Refunded","ফেরত")} {amount(row.refunded)}</Text>}
      </View>)}
      {data.history.more && <Button title={t("Older transactions","আগের লেনদেন")} disabled={busy} quiet
        onPress={()=>refresh(data.history?.entries.at(-1)?.id)}/>}
    </>}
    <Button title={data.history?t("Refresh latest","সাম্প্রতিক লেনদেন দেখুন"):t("Refresh","হালনাগাদ করুন")} disabled={busy} quiet onPress={()=>refresh()}/>
  </>;
}
