import { Text, View } from "react-native";
import { basketLine, matchesContext, matchesHold, paymentOpen, type BasketResult, type VerifiedQuotation } from "@ezpos/pos-core";
import { Code } from "../trade/PaymentCode";
import { Button, ui } from "../ui";
import type { BasketProps, BasketState } from "./useBaskets";

type Props = Pick<BasketProps,"request" | "rows" | "customer" | "extras" | "pricing" | "run" | "busy" | "finish"> & {
  state: BasketState;
  waiting: BasketResult;
};

// Acknowledge the original write before replacing the local basket. Only a
// matching hold can clear it. Never open a retrieved hold over another cart.
export function BasketOutcome({state, waiting, request, rows, customer, extras, pricing, run, busy, finish}: Props) {
  const { t, money, items, basic, labels, gatewayLabel, setWaiting } = state;
  const button = (title:string,action:()=>void,quiet=false,disabled=false) =>
    <Button title={title} onPress={action} quiet={quiet} disabled={busy||disabled}/>;
  const back=button(t("Back to register","রেজিস্টারে ফিরুন"),()=>finish(),true);
  if(waiting?.action==="verified") return <>
    <Text style={ui.title}>{waiting.quoteNumber} · {gatewayLabel[waiting.method]} · {waiting.status}</Text>
    <Text style={ui.label}>{t("Cash","নগদ")} {money(waiting.cash)} · {gatewayLabel[waiting.method]} {money(waiting.balance)}</Text>
    {waiting.code && <Code value={waiting.code}/>}
    <Text selectable style={ui.detail}>{waiting.transactionId}</Text>
    {waiting.invoice && <Text style={ui.heading}>{waiting.invoice} · {money(waiting.total)}</Text>}
    {paymentOpen(waiting)?<>
      <Text style={ui.label}>{waiting.status==="review"?t("Manager review required.","ম্যানেজারের যাচাই প্রয়োজন।"):t("Wait for provider confirmation.","পেমেন্ট নিশ্চিত হওয়া পর্যন্ত অপেক্ষা করুন।")} {t("Do not collect again.","আবার টাকা নেবেন না।")}</Text>
      {button(t("Check payment","পেমেন্ট যাচাই করুন"),()=>run(async()=>{
        const result=await request<VerifiedQuotation>({action:"checkPayment",key:waiting.key});
        if(result.key!==waiting.key || result.transactionId!==waiting.transactionId) throw Error("Check the original payment.");
        setWaiting(result);
      }))}
    </>:button(t("Done","সম্পন্ন"),()=>run(async()=>{
      await request({action:"ack",key:waiting.key});
      finish(undefined,waiting.status==="completed");
    }))}
  </>;
  const occupied=waiting.action==="retrieve" && rows.length>0;
  const clear=waiting.action==="hold" && matchesContext(customer?.id??null,extras,waiting) && basic && matchesHold(items,waiting.items,pricing,waiting);
  return <>
    <Text style={ui.title}>{waiting.action==="convert"?(waiting.payment?.method==="due"?t("Part paid","আংশিক পরিশোধিত"):t("Paid receipt","পরিশোধিত রসিদ")):waiting.action==="transition"?t("Status updated","অবস্থা বদলেছে"):waiting.action==="quote"?t("Draft saved","খসড়া সংরক্ষিত"):waiting.action==="hold"?t("Basket held","ঝুড়ি রাখা হয়েছে"):t("Basket retrieved","ঝুড়ি পাওয়া গেছে")}</Text>
    <View style={ui.card}>
      {waiting.action==="convert" ? <Text selectable style={ui.heading}>{waiting.quoteNumber} · {waiting.invoice} · {money(waiting.total)}</Text>
        : waiting.action==="transition" ? <Text style={ui.heading}>{waiting.quoteNumber} · {waiting.status}</Text>
        : waiting.action==="quote" ? <Text style={ui.heading}>{waiting.quoteNumber} · {money(waiting.total)}</Text>
        : waiting.action==="hold" ? <Text style={ui.heading}>#{waiting.id} · {waiting.name}</Text>
        : waiting.items.map(i=><Text key={i.variantId+":"+(i.uomConversionId??0)} style={ui.label}>{i.productName} × {i.quantity} {i.unit}
          {i.batchId?" · "+i.batch+" #"+i.batchId:""}{i.serialNumbers?" · "+i.serialNumbers.join(", "):""}
          {i.priceOverride?" · "+t("Override","পরিবর্তিত মূল্য")+" "+money(i.priceOverride.unitPrice):""}</Text>)}
      {waiting.action==="convert" && waiting.payment && <Text style={ui.label}>{t("Cash","নগদ")} {money(waiting.payment.cash)} · {labels[waiting.payment.method]} {money(waiting.balance??0)}</Text>}
      {waiting.action==="retrieve" && <>
        {waiting.customer && <Text style={ui.label}>{waiting.customer.name} · #{waiting.customer.id}</Text>}
        {waiting.delivery && <Text style={ui.detail}>{t("Delivery","ডেলিভারি")} · {waiting.delivery.name} · {waiting.delivery.address}</Text>}
        {waiting.charges?.map((c,i)=><Text key={i} style={ui.detail}>{c.label} · {money(c.amount)}</Text>)}
      </>}
    </View>
    {waiting.action!=="convert" && <Text style={ui.detail}>{t("No payment taken. Stock is not reserved.","পেমেন্ট নেওয়া হয়নি। মজুত বরাদ্দ হয়নি।")}</Text>}
    {occupied ? <><Text style={ui.error}>{t("Empty the current basket before restoring.","আগে বর্তমান ঝুড়ি খালি করুন।")}</Text>{back}</> :
      button(waiting.action==="retrieve"?t("Open basket","ঝুড়ি খুলুন"):t("Done","সম্পন্ন"),()=>run(async()=>{
        const next = waiting.action==="retrieve" ? waiting.items.map(i=>({
          ...basketLine(i.variantId,i),
          ...(i.batch && {batch:i.batch}),
          ...(i.soldByWeight && {soldByWeight:true}),
          name:i.productName+" · "+(i.sku||"#"+i.variantId),
          unit:{id:i.uomConversionId??null,label:i.unit,factor:i.conversionFactor??1},
        })) : clear ? [] : undefined;
        await request({action:"ack",key:waiting.key});
        finish(next, waiting.action==="convert",waiting.action==="retrieve" ? {
          ...(waiting.customer && {customer:waiting.customer}),
          ...(waiting.delivery && {delivery:waiting.delivery}),
          ...(waiting.charges && {charges:waiting.charges}),
          ...(waiting.discount && {discount:waiting.discount}),
          ...(waiting.couponCode && {couponCode:waiting.couponCode}),
        } : undefined);
      }))}
  </>;
}
