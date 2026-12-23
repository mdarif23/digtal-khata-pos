import {blankReceiptSearch,receiptQuery,refundFilters,currentDocument} from "@ezpos/pos-core";
import { useState } from "react";
import * as Print from "expo-print";
import { documentHtml } from "@ezpos/pos-core";
import { Alert, Share, Text, View } from "react-native";
import { type BasketPricing, mayConvert, quoteCapabilities, type ReceiptPage, type CounterReceiptDetail } from "@ezpos/pos-core";
import { basketLine, type QuotationExtras } from "@ezpos/pos-core";
import * as Crypto from "expo-crypto";
import { Code } from "./Trade";
import { gatewayMethods, paymentOpen, verifiedPortion, type GatewayMethod, type VerifiedQuotation } from "@ezpos/pos-core";
import { matchesContext, type HoldContext, quoteMethods, quotationSplit, type QuoteMethod, matchesHold, quoteActions, type BasketMenu, type BasketResult, type BasketReview, type BranchQuoteDetail } from "@ezpos/pos-core";
import type { Customer, Row } from "../platform/cash";
import { Button, Field, ui } from "./ui";

type Props = {
  request: <T>(body:unknown) => Promise<T>;
  initial: BasketMenu;
  extras: QuotationExtras;
  advanced: boolean;
  rows: Row[];
  customer: Customer|null;
  bn: boolean;
  currency: string;
  busy: boolean;
  run: (work:()=>Promise<void>)=>Promise<void>;
  pricing: BasketPricing;
  finish: (rows?: Row[], paid?: boolean, restored?: BasketPricing & HoldContext)=>void;
};
export function Baskets({request,initial,rows,pricing,extras,advanced,customer,bn,currency,busy,run,finish}:Props) {
  const t = (en:string, b:string) => bn ? b : en;
  const [menu,setMenu] = useState(initial);
  const [waiting,setWaiting] = useState(initial.waiting);
  const [detail,setDetail] = useState<BranchQuoteDetail>();
  const [history,setHistory]=useState<ReceiptPage>();
  const [filters,setFilters]=useState(blankReceiptSearch);
  const [submitted,setSubmitted]=useState(blankReceiptSearch);
  const [receipt,setReceipt]=useState<CounterReceiptDetail>();
  function lookup(more=false) {
    void run(async()=>{
      const query=more?submitted:filters;
      const before=more && history ? history.items[history.items.length-1].id : undefined;
      const page=await request<ReceiptPage>(receiptQuery(query,before));
      setSubmitted(query);
      setHistory({...page,items:more && history?[...history.items,...page.items]:page.items});
    });
  }
  const [preview,setPreview] = useState<BasketReview>();
  const [search,setSearch] = useState("");
  const [name,setName] = useState("");
  const [notes,setNotes] = useState("");
  const [uncertain,setUncertain] = useState(false);
  const items=rows.map(r=>basketLine(r.variantId,{...r,uomConversionId:r.unit.id,conversionFactor:r.unit.factor}));
  const capable=advanced?{advanced:true,handoff:true,packs:true}:{};
  const [gateway,setGateway]=useState<GatewayMethod>();
  const gatewayLabel={card:t("Card","কার্ড"),bangla_qr:t("Bangla QR","বাংলা কিউআর")};
  const [method,setMethod]=useState<QuoteMethod>();
  const [cash,setCash]=useState("");
  const portion=gateway && detail && verifiedPortion(detail.total,cash,gateway,menu.gateways);
  const split=method && detail && quotationSplit(detail.total,cash,method,menu.methods);
  const labels={due:t("Customer due","ক্রেতার বাকি"),store_credit:t("Store credit","স্টোর ক্রেডিট"),loyalty_points:t("Loyalty points","লয়্যালটি পয়েন্ট")};
  const packed=items.some(i=>i.uomConversionId);
  const basic=!packed || advanced;
  const fees=!!(extras.delivery || extras.charges?.length);
  const offer={...(packed && {packs:true}),...pricing,...extras,items,customerId:customer?.id??null,notes};
  const money = (n:number) => currency+" "+n.toFixed(2);
  const button = (title:string,action:()=>void,quiet=false,disabled=false) =>
    <Button title={title} onPress={action} quiet={quiet} disabled={busy||disabled}/>;
  function outputActions(doc:CounterReceiptDetail|BranchQuoteDetail) {
    const copy="invoice" in doc;
    return <>
      {button(copy?t("Print receipt","রসিদ প্রিন্ট"):t("Print quotation","কোটেশন প্রিন্ট"),()=>run(async()=>{
        const text=await currentDocument(request,doc);
        await Print.printAsync({html:documentHtml(text)});
      }),true)}
      {button(copy?t("Share receipt","রসিদ শেয়ার"):t("Share quotation","কোটেশন শেয়ার"),()=>run(async()=>{
        const message=await currentDocument(request,doc);
        await Share.share({message});
      }),true)}
      {copy && doc.linkAvailable && button(t("Share public link","পাবলিক লিংক শেয়ার"),()=>Alert.alert(
        t("Share this receipt?","এই রসিদটি শেয়ার করবেন?"),
        t("Anyone with the link can view this receipt for 24 hours.","লিংকটি দিয়ে ২৪ ঘণ্টা রসিদ দেখা যাবে।"),
        [{text:t("Cancel","বাতিল"),style:"cancel"},{text:t("Create link","লিংক তৈরি"),onPress:()=>run(async()=>{
          const link=await request<{url:string}>({action:"receiptLink",id:doc.id});
          await Share.share({message:link.url});
        })}]),true)}
    </>;
  }
  function reload() {
    void run(async()=>{
      const next = await request<BasketMenu>({action:"menu",verified:true,search,...capable});
      setMenu(next);
      setWaiting(next.waiting);
      setPreview(undefined);
      setUncertain(false);
    });
  }
  function write(body:{action:BasketResult["action"]} & Record<string,unknown>) {
    void run(async()=>{
      const key=Crypto.randomUUID();
      setUncertain(true);
      setDetail(undefined);setGateway(undefined);setMethod(undefined);setCash("");
      const result=await request<BasketResult>({...body,key});
      if (result.key!==key || result.action!==body.action) throw Error("Check the saved basket.");
      setWaiting(result);
      setUncertain(false);
    });
  }
  const back=button(t("Back to register","রেজিস্টারে ফিরুন"),()=>finish(),true);
  if (uncertain) return <>
    <Text style={ui.label}>{t("Check the last result. Do not collect cash again.","শেষ ফলাফল যাচাই করুন। আবার টাকা নেবেন না।")}</Text>
    {button(t("Check saved baskets","সংরক্ষিত ঝুড়ি দেখুন"),reload)}
    {back}
  </>;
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
  if (waiting) {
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
    {outputActions(receipt)}
    {button(t("Back to receipts","রসিদে ফিরুন"),()=>setReceipt(undefined),true)}
  </>;
  if (history) return <>
    <Text style={ui.heading}>{history.branch?t("Branch receipts","শাখার রসিদ"):t("My register receipts","আমার রেজিস্টারের রসিদ")}</Text>
    {button(t("Back to list","তালিকায় ফিরুন"),()=>setHistory(undefined),true)}
    <Field label={t("Invoice number","চালান নম্বর")} maxLength={80} value={filters.search} onChangeText={search=>setFilters({...filters,search})}/>
    {menu.receiptFilters && <>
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
      onPress={()=>run(async()=>setReceipt(await request<CounterReceiptDetail>({action:"receipt",id:r.id})))}/>)}
    {history.more && button(t("Load more","আরও দেখুন"),()=>lookup(true),true)}
  </>;
  if (detail) return <>
    <Text style={ui.title}>{detail.number} · {detail.status}</Text>
    {detail.validUntil && <Text style={ui.detail}>{t("Valid until","মেয়াদ")} {detail.validUntil.slice(0,10)}</Text>}
    {outputActions(detail)}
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
      ()=>run(async()=>setReceipt(await request<CounterReceiptDetail>({action:"receipt",id:detail.saleId}))),true)}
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
  return <>
    <Text style={ui.heading}>{t("Holds and quotations","রাখা ঝুড়ি ও কোটেশন")}</Text>
    {back}
    {menu.receipts && button(t("Receipt history","রসিদের ইতিহাস"),()=>lookup(),true)}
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
