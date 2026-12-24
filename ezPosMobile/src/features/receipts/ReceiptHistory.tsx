import { refundFilters } from "@ezpos/pos-core";
import type { useReceiptHistory } from "./useReceiptHistory";
import { Text, View } from "react-native";
import { Button, Field, ui } from "../ui";
import { DocumentActions, type DocumentTools } from "./DocumentActions";

export function ReceiptHistory({ state, currency, receiptFilters, ...tools }: DocumentTools & {
  state: ReturnType<typeof useReceiptHistory>;
  currency: string;
  receiptFilters?: boolean;
}) {
  const { receipt, setReceipt, history, setHistory, filters, setFilters, lookup, open } = state;
  const { busy, bn } = tools;
  const t = (en:string, b:string) => bn ? b : en;
  const money = (n:number) => currency+" "+n.toFixed(2);
  const button = (title:string,action:()=>void,quiet=false,disabled=false) =>
    <Button title={title} onPress={action} quiet={quiet} disabled={busy||disabled}/>;
  if (receipt) return <>
    <Text selectable style={ui.heading}>{receipt.invoice} · {receipt.status}</Text>
    <Text style={ui.detail}>{new Date(receipt.date).toLocaleString()}</Text>
    {receipt.items.map((i,index)=><View style={ui.card} key={index}>
      <Text style={ui.label}>{i.name} · {i.variant} × {i.quantity} {i.unit} · {money(i.total)}</Text>
      {i.unitPrice!=null && <Text style={ui.detail}>{i.overridden?t("Overridden price","পরিবর্তিত মূল্য"):t("Unit price","একক মূল্য")} · {money(i.unitPrice)} / {i.unit}</Text>}
      {!!i.serials.length && <Text selectable style={ui.detail}>{i.serials.join(", ")}</Text>}
    </View>)}
    <Text style={ui.detail}>{t("Discount","ছাড়")} {money(receipt.discount)} · {t("VAT","ভ্যাট")} {money(receipt.vat)} · {t("Charges","চার্জ")} {money(receipt.charges)}</Text>
    <Text style={ui.heading}>{t("Total","মোট")} · {money(receipt.total)}</Text>
    {receipt.chargeLines?.map((c,i)=><Text key={i} style={ui.detail}>{c.label} · {money(c.amount)}</Text>)}
    {receipt.deliveryFee != null && <Text style={ui.label}>{t("Delivery","ডেলিভারি")} · {money(receipt.deliveryFee)}</Text>}
    {receipt.payments.map((p,i)=><Text key={i} style={ui.detail}>{p.method} · {money(p.amount)}</Text>)}
    <Text style={ui.label}>{t("Due","বাকি")} {money(receipt.due)} · {t("Change","ফেরত")} {money(receipt.change)}</Text>
    {!!receipt.refunded && <Text style={ui.detail}>{t("Refunded","ফেরত")} {money(receipt.refunded)}</Text>}
    <DocumentActions doc={receipt} {...tools}/>
    {button(t("Back to receipts","রসিদে ফিরুন"),()=>setReceipt(undefined),true)}
  </>;
  if (history) return <>
    <Text style={ui.heading}>{history.branch?t("Branch receipts","শাখার রসিদ"):t("My register receipts","আমার রেজিস্টারের রসিদ")}</Text>
    {button(t("Back to list","তালিকায় ফিরুন"),()=>setHistory(undefined),true)}
    <Field label={t("Invoice number","চালান নম্বর")} maxLength={80} value={filters.search} onChangeText={search=>setFilters({...filters,search})}/>
    {receiptFilters && <>
      <Field label={t("From · shop date YYYY-MM-DD","শুরু · YYYY-MM-DD")} maxLength={10} value={filters.from} onChangeText={from=>setFilters({...filters,from})}/>
      <Field label={t("Through · shop date YYYY-MM-DD","শেষ · YYYY-MM-DD")} maxLength={10} value={filters.to} onChangeText={to=>setFilters({...filters,to})}/>
      <Text style={ui.label}>{t("Refund status","ফেরতের অবস্থা")}</Text>
      <View style={ui.wrap}>{refundFilters.map((refund,i)=><Button key={refund}
        title={(filters.refund===refund?"✓ ":"")+(bn?["সব","ফেরত নেই","আংশিক ফেরত","সম্পূর্ণ ফেরত"]:["All","No returns","Partial","Refunded"])[i]}
        onPress={()=>setFilters({...filters,refund})} quiet disabled={busy}/>)}</View>
    </>}
    {button(t("Find receipts","রসিদ খুঁজুন"),()=>lookup())}
    {!history.items.length && <Text style={ui.label}>{t("No receipts found","রসিদ পাওয়া যায়নি")}</Text>}
    {history.items.map(r=><Button key={r.id} quiet disabled={busy}
      title={r.invoice+" · "+money(r.total)+" · "+r.status+(r.hasReturns && r.status==="completed"?t(" · Partial"," · আংশিক"):"")+(r.delivery?t(" · Delivery"," · ডেলিভারি"):"")+"\n"+new Date(r.date).toLocaleString()}
      onPress={()=>open(r.id)}/>)}
    {history.more && button(t("Load more","আরও দেখুন"),()=>lookup(true),true)}
  </>;
  return null;
}
