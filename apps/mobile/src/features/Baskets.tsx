import { Text, View } from "react-native";
import { type BasketReview, type BranchQuoteDetail } from "@ezpos/pos-core";
import { Button, Field, ui } from "./ui";
import { ReceiptHistory } from "./receipts/ReceiptHistory";
import { type BasketProps, useBaskets } from "./baskets/useBaskets";
import { QuotationDetail } from "./baskets/QuotationDetail";
import { BasketOutcome } from "./baskets/BasketOutcome";

export function Baskets(props: BasketProps) {
  const { request, rows, pricing, extras, customer, bn, currency, busy, run, finish } = props;
  const state = useBaskets(props);
  const { t, money, menu, waiting, receipts, detail, setDetail, preview, setPreview, search, setSearch, name, setName,
    notes, setNotes, uncertain, items, capable, packed, basic, fees, offer, reload, write } = state;
  const button = (title:string,action:()=>void,quiet=false,disabled=false) =>
    <Button title={title} onPress={action} quiet={quiet} disabled={busy||disabled}/>;
  const back=button(t("Back to register","রেজিস্টারে ফিরুন"),()=>finish(),true);
  if (uncertain) return <>
    <Text style={ui.label}>{t("Check the last result. Do not collect cash again.","শেষ ফলাফল যাচাই করুন। আবার টাকা নেবেন না।")}</Text>
    {button(t("Check saved baskets","সংরক্ষিত ঝুড়ি দেখুন"),reload)}
    {back}
  </>;
  if (waiting) return <BasketOutcome state={state} waiting={waiting} {...props}/>;
  if (receipts.receipt || receipts.history) return <ReceiptHistory
    state={receipts} request={request} run={run} busy={busy} bn={bn}
    currency={currency} receiptFilters={menu.receiptFilters} />;
  if (detail) return <QuotationDetail state={state} detail={detail} request={request} run={run}
    busy={busy} bn={bn} rows={rows}/>;
  return <>
    <Text style={ui.heading}>{t("Holds and quotations","রাখা ঝুড়ি ও কোটেশন")}</Text>
    {back}
    {menu.receipts && button(t("Receipt history","রসিদের ইতিহাস"),()=>receipts.lookup(),true)}
    {rows.length>0 ? !basic ? <Text style={ui.error}>{t("Use base units for holds and quotations.","ঝুড়ি রাখা ও কোটেশনে মূল একক ব্যবহার করুন।")}</Text> : <>
      {menu.handoff || (!fees && !customer) ? <View style={ui.card}>
        <Field label={t("Hold name","ঝুড়ির নাম")} value={name} onChangeText={setName} maxLength={120}/>
        {button(t("Hold basket","ঝুড়ি রাখুন"),()=>write({action:"hold",...(packed && {packs:true}),name,items,...pricing,...extras,...(customer && {customerId:customer.id}),...(menu.handoff && {handoff:true})}),false,!name.trim())}
      </View> : <Text style={ui.detail}>{t("Check access to customer and delivery holds.","ক্রেতা ও ডেলিভারির ঝুড়ি রাখার অনুমতি যাচাই করুন।")}</Text>}
      {packed && !menu.packQuotes && <Text style={ui.detail}>{t("Packaged quotations need updated connected pricing.","প্যাকেটের কোটেশনের জন্য সংযুক্ত মূল্য ব্যবস্থা হালনাগাদ করুন।")}</Text>}
      {(!packed || menu.packQuotes) && menu.create && <View style={ui.card}>
        <Text style={ui.heading}>{t("Quotation","কোটেশন")} · {customer?.name??t("Walk-in","সাধারণ ক্রেতা")}</Text>
        <Field label={t("Notes (optional)","নোট (ঐচ্ছিক)")} value={notes} maxLength={500} onChangeText={s=>{setNotes(s);setPreview(undefined);}} editable={!busy}/>
        {preview ? <>
          {preview.packages?.map((p,i)=><Text key={i} style={ui.detail}>{p.name} · {p.quantity} {p.unit} × {p.factor} · {money(p.price)} / {p.unit}</Text>)}
          {preview.charges?.map((c,i)=><Text key={i} style={ui.detail}>{c.label} · {money(c.amount)}</Text>)}
          {preview.deliveryFee!=null && <Text style={ui.detail}>{t("Delivery","ডেলিভারি")} · {money(preview.deliveryFee)}</Text>}
          <Text style={ui.label}>{t("VAT","ভ্যাট")} {money(preview.vat)} · {t("Discount","ছাড়")} {money(preview.savings ?? 0)} · {t("Total","মোট")} {money(preview.total)}</Text>
          {button(t("Save draft quotation","খসড়া কোটেশন সংরক্ষণ"),()=>write({action:"quote",...offer,review:preview.review}))}
        </> : button(t("Review quotation","কোটেশন দেখুন"),()=>run(async()=>setPreview(await request<BasketReview>({action:"review",...offer}))))}
      </View>}
    </> : null}
    <Field label={t("Hold name or quotation number","ঝুড়ির নাম বা কোটেশন নম্বর")} value={search} onChangeText={setSearch} maxLength={80}/>
    {button(t("Search / refresh","খুঁজুন / হালনাগাদ"),reload,true)}
    {!rows.length && <>
      <Text style={ui.heading}>{t("Retrieve a hold","রাখা ঝুড়ি নিন")}</Text>
      {!menu.holds.length && <Text style={ui.detail}>{t("No holds found","কোনো ঝুড়ি পাওয়া যায়নি")}</Text>}
      {menu.holds.map(h=><Button key={h.id} quiet disabled={busy || h.compatibility==="web"}
        title={h.name+(h.compatibility?" · "+({web:t("Web only","শুধু ওয়েব"),installed:t("Installed only","শুধু অ্যাপ"),shared:t("Shared","ওয়েব ও অ্যাপ")})[h.compatibility]:"")+" · #"+h.id+" · "+h.count+t(h.count===1?" line":" lines","টি লাইন")+(h.delivery?t(" · Delivery"," · ডেলিভারি"):"")} onPress={()=>write({action:"retrieve",id:h.id,...capable})}/>)}
    </>}
    {menu.view && <>
      <Text style={ui.heading}>{t("Branch quotations","শাখার কোটেশন")}</Text>
      {!menu.quotes.length && <Text style={ui.detail}>{t("No quotations found","কোনো কোটেশন পাওয়া যায়নি")}</Text>}
      {menu.quotes.map(q=><Button key={q.id} quiet disabled={busy}
        title={q.number+" · "+q.status+" · "+money(q.total)}
        onPress={()=>run(async()=>setDetail(await request<BranchQuoteDetail>({action:"detail",id:q.id})))}/>)}
    </>}
  </>;
}
