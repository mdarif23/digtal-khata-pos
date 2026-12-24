import { Alert, Text, View } from "react-native";
import { gatewayMethods, mayConvert, quoteActions, quoteCapabilities, quoteMethods, type BranchQuoteDetail } from "@ezpos/pos-core";
import { DocumentActions } from "../receipts/DocumentActions";
import { ui, Field, Button } from "../ui";
import type { BasketProps, BasketState } from "./useBaskets";

type Props = Pick<BasketProps, "request" | "run" | "busy" | "bn" | "rows"> & {
  state: BasketState;
  detail: BranchQuoteDetail;
};

export function QuotationDetail({ state, detail, request, run, busy, bn, rows }: Props) {
  const { t, money, menu, receipts, setDetail, gateway, setGateway, method, setMethod, cash,
    setCash, labels, gatewayLabel, portion, split, write } = state;
  const button = (title:string,action:()=>void,quiet=false,disabled=false) =>
    <Button title={title} onPress={action} quiet={quiet} disabled={busy||disabled}/>;
  return <>
    <Text style={ui.title}>{detail.number} · {detail.status}</Text>
    {detail.validUntil && <Text style={ui.detail}>{t("Valid until","মেয়াদ")} {detail.validUntil.slice(0,10)}</Text>}
    <DocumentActions doc={detail} request={request} run={run} busy={busy} bn={bn}/>
    {detail.customer && <Text style={ui.label}>{detail.customer}</Text>}
    {detail.items.map((i,index)=><Text key={index} style={ui.label}>{i.name} · {i.quantity} × {money(i.price)} · {money(i.total)}
      {detail.selections?.[index]?.overridden?" · "+t("Override","পরিবর্তিত মূল্য"):""}
      {detail.selections?.[index]?.batchId?" · "+t("Batch","ব্যাচ")+" #"+detail.selections[index].batchId:""}
      {detail.selections?.[index]?.serialNumbers?.join(", ") ? " · "+detail.selections[index].serialNumbers?.join(", "):""}</Text>)}
    {detail.charges?.map((c,i)=><Text key={i} style={ui.detail}>{c.label} · {money(c.amount)}</Text>)}
    {detail.deliveryFee!=null && <Text style={ui.detail}>{t("Delivery","ডেলিভারি")} · {money(detail.deliveryFee)}</Text>}
    <Text style={ui.detail}>{t("Discount","ছাড়")} {money(detail.discount)} · {t("VAT","ভ্যাট")} {money(detail.vat)}</Text>
    <Text style={ui.heading}>{t("Total","মোট")} · {money(detail.total)}</Text>
    {detail.notes && <Text style={ui.detail}>{detail.notes}</Text>}
    {detail.validUntil && <Text style={ui.detail}>{t("Valid until","মেয়াদ")} · {detail.validUntil}</Text>}
    {!method && mayConvert(menu,detail,!rows.length) && (gateway?<View style={ui.card}>
      <Text style={ui.heading}>{gatewayLabel[gateway]}</Text>
      {menu.gateways?.split && <Field label={t("Cash portion (optional)","নগদ অংশ (ঐচ্ছিক)")} value={cash} onChangeText={setCash} editable={!busy} keyboardType="decimal-pad"/>}
      {portion ? <>
        <Text style={ui.label}>{t("Cash","নগদ")} {money(portion.cash)} · {gatewayLabel[gateway]} {money(portion.balance)}</Text>
        {button(t("Start verified payment","যাচাইযোগ্য পেমেন্ট শুরু করুন"),()=>write({action:"verified",method:gateway,cash:portion.cash,
          ...quoteCapabilities(detail),id:detail.id,total:detail.total,version:detail.version,shiftId:menu.shiftId}))}
      </>:<Text style={ui.detail}>{t("Check the amount and QR limits.","পরিমাণ ও কিউআর সীমা যাচাই করুন।")}</Text>}
      {button(t("Cancel payment","পেমেন্ট বাতিল"),()=>setGateway(undefined),true)}
    </View>:gatewayMethods.map(m=>menu.gateways?.[m] && <Button key={m} quiet disabled={busy}
      title={t("Pay by ","পেমেন্ট · ")+gatewayLabel[m]} onPress={()=>{setCash("");setGateway(m);}}/>))}
    {!gateway && mayConvert(menu,detail,!rows.length) && detail.linkedCustomer && <View style={{gap:8}}>
      {method ? <View style={ui.card}>
        <Text style={ui.label}>{t("Cash","নগদ")} + {labels[method]}</Text>
        <Field label={t("Cash portion","নগদ অংশ")} keyboardType="decimal-pad" value={cash} onChangeText={setCash} editable={!busy}/>
        {split ? <>
          <Text style={ui.label}>{labels[method]} · {money(split.balance)}{split.payment.points?" · "+split.payment.points+" "+t("points","পয়েন্ট"):""}</Text>
          {button(t("Confirm split payment","বিভক্ত পেমেন্ট নিশ্চিত করুন"),()=>Alert.alert(detail.number,
            t("Cash","নগদ")+" "+money(split.payment.cash)+" · "+labels[method]+" "+money(split.balance),[
              {text:t("Back","ফিরুন"),style:"cancel"},
              {text:t("Confirm","নিশ্চিত করুন"),onPress:()=>write({action:"convert",...quoteCapabilities(detail),
                id:detail.id,version:detail.version,shiftId:menu.shiftId,total:detail.total,payment:split.payment})}]))}
        </> : <Text style={ui.detail}>{t("Check the cash portion and redemption limits.","নগদ অংশ ও পয়েন্ট সীমা যাচাই করুন।")}</Text>}
        {button(t("Cancel payment","পেমেন্ট বাতিল"),()=>setMethod(undefined),true)}
      </View> : quoteMethods.map(m=>menu.methods?.[m] && <Button key={m} quiet disabled={busy}
        title={t("Cash","নগদ")+" + "+labels[m]} onPress={()=>{setCash("");setMethod(m);}}/>)}
    </View>}
    {!gateway && !method && mayConvert(menu,detail,!rows.length) && button(t("Convert to cash sale","নগদ বিক্রয় করুন"),()=>
      Alert.alert(t("Confirm exact cash?","সঠিক নগদ নিশ্চিত করবেন?"), detail.number+" · "+money(detail.total)+"\n"+
        t("Confirm only after receiving the full amount.","পুরো টাকা পাওয়ার পর নিশ্চিত করুন।"),[
        {text:t("Back","ফিরুন"),style:"cancel"},
        {text:t("Confirm payment","পেমেন্ট নিশ্চিত করুন"),onPress:()=>write({action:"convert",...quoteCapabilities(detail),id:detail.id,
          total:detail.total,version:detail.version,shiftId:menu.shiftId})}]))}
    {detail.saleId && menu.receipts && button(t("View linked receipt","বিক্রয়ের রসিদ দেখুন"),
      ()=>receipts.open(detail.saleId!),true)}
    {!gateway && !method && menu.create && quoteActions(detail.status).map(to=>{
      const label = {sent:t("Mark as sent","পাঠানো হয়েছে"), accepted:t("Mark as accepted","গৃহীত হয়েছে"),
        rejected:t("Mark as rejected","প্রত্যাখ্যাত হয়েছে"), cancelled:t("Cancel quotation","কোটেশন বাতিল করুন")}[to];
      return <Button key={to} title={label} quiet disabled={busy} onPress={()=>Alert.alert(label+"?",
        detail.number+" · "+t("This changes the record only. No message is sent.","শুধু রেকর্ড বদলাবে। কোনো বার্তা পাঠানো হবে না।"),
        [{text:t("Back","ফিরুন"),style:"cancel"},{text:t("Confirm","নিশ্চিত করুন"),
          onPress:()=>write({action:"transition",id:detail.id,version:detail.version,to})}])}/>;
    })}
    {button(t("Back to list","তালিকায় ফিরুন"),()=>{setGateway(undefined);setMethod(undefined);setDetail(undefined);},true)}
  </>;
}
