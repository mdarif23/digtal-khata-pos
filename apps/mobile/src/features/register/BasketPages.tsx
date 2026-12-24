import { BasketEditor } from "../BasketEditor";
import { QuickProducts } from "../QuickProducts";
import { Baskets } from "../Baskets";
import { Tracking } from "../Tracking";
import { Text, View } from "react-native";
import { completeBundle } from "../../platform/cash";
import { ui } from "../ui";
import { Delivery } from "../Delivery";
import type { ScanView } from "./view";

export function BasketPages({ model, button, scannerPanel, chooseCustomer }: ScanView & {
  chooseCustomer: React.ReactNode;
}) {
  const {
    api, summary, bn, t, wide, busy, setError, page, setItems, setMore, setText, search, state,
    rows, setRows, pricing, setPricing, offers, extras, setExtras, zones, basketMenu,
    selection, setSelection, quick, setQuick, customer, setCustomer, setName, setQuote, shift,
    go, run, showQuick, money,
  } = model;
  return (
    <>
      {page==="delivery" && <Delivery initial={extras} zones={zones} bn={bn}
        save={value=>{setExtras(value);setQuote(undefined);go("cart");}} cancel={()=>go("cart")}/>}
      {page==="editBasket" && <BasketEditor rows={rows} pricing={pricing} bn={bn} allowed={!!state?.manualDiscount} canOverride={!!state?.priceOverride}
        apply={(next,changes)=>{setRows(next);setPricing(changes);go("cart");}}
        cancel={()=>go("cart")}/>}
      {page==="quick" && showQuick && <QuickProducts initial={quick} busy={busy} bn={bn} run={run}
        back={()=>go("sell")} search={(q,after)=>api.catalog(q,false,after)}
        save={tiles=>run(async()=>{
          setQuick(await api.quickKeys(shift!.id,tiles));
          go("sell");
        })}
        pick={id=>run(async()=>{
          const product=await api.quickItem(shift!.id,id);
          if(product.id!==id) throw Error(t("Refresh speed keys.","দ্রুত পণ্য হালনাগাদ করুন।"));
          setText(product.sku || product.name);setItems([product]);setMore(false);
          go("sell");
        })}/>}
      {page==="offers" && <>
        <Text style={ui.heading}>{t("Bundle offers","বান্ডেল অফার")}</Text>
        <Text style={ui.detail}>{offers.length?t("Add only the missing units. The server confirms savings at checkout.","শুধু বাকি পণ্য যোগ করুন। পেমেন্টের আগে ছাড় যাচাই করুন।"):
          t("No available bundles at this branch.","এই শাখায় কোনো বান্ডেল নেই।")}</Text>
        {offers.map(offer=><View key={offer.id} style={ui.card}>
          <Text style={ui.label}>{offer.name}
            {typeof offer.rule?.bundlePrice==="number"?" · "+summary.currency+" "+money(offer.rule.bundlePrice):""}</Text>
          {offer.components.map(c=><Text key={c.variantId} style={ui.detail}>{c.productName} · {c.sku} × {c.quantity} {c.unit}</Text>)}
          {button(t("Add missing items","বাকি পণ্য যোগ করুন"),()=>run(async()=>{
            const next=completeBundle(rows,offer);
            if(next===rows) throw Error(t("All items already in basket.","সব পণ্য ঝুড়িতে আছে।"));
            setRows(next);
            go("cart");
          }))}
        </View>)}
        {button(t("Back","ফিরুন"),()=>go(rows.length?"cart":"sell"),true)}
      </>}
      {page==="sell" && !wide && !rows.length && state?.customerLookup && !api.disconnected &&
        (customer ? button(customer.name+" · "+t("View basket","ঝুড়ি দেখুন"),()=>go("cart"),true) : chooseCustomer)}
      {page==="tracking" && selection && <Tracking scannerPanel={scannerPanel} product={selection.product} first={selection.first}
        original={selection.original} bn={bn} busy={busy} run={run}
        search={(q,after)=>api.tracking(selection.product.id,selection.kind,q,after)}
        done={row=>{
          if(row!==undefined){
            setRows(old=>{
              const rest=old.filter(r=>r.variantId!==selection.product.id);
              const oldLine=selection.original;
              const sameUnit=oldLine?.unit.id===row?.unit.id && oldLine?.unit.factor===row?.unit.factor;
              return row?[...rest,{...row,...(sameUnit && oldLine?.discount && {discount:oldLine.discount}),
                ...(sameUnit && oldLine?.priceOverride && {priceOverride:oldLine.priceOverride})}]:rest;
            });
            setQuote(undefined);
          }
          setSelection(undefined);
          go(selection.fromCart?"cart":"sell");
        }}/>}
      {page === "baskets" && basketMenu ? (
        <Baskets extras={extras} advanced={!!state?.advanced} pricing={pricing} initial={basketMenu} request={api.baskets} bn={bn} rows={rows}
          customer={customer} currency={summary.currency} run={run} busy={busy}
          finish={(next,paid,restored) => {
            if (paid) {
              setText("");
              setItems([]);
              go("sell");
              void search("").catch(()=>setError(t("Refresh stock before continuing.","আগে মজুত হালনাগাদ করুন।")));
              return;
            }
            if (next) {
              const {customer:buyer,delivery,charges,...discounts}=restored??{};
              setExtras({...(delivery && {delivery:{...delivery,instructions:delivery.instructions??""}}),...(charges && {charges})});
              setPricing(discounts);
              setCustomer(buyer??null);
              setName("");
              setQuote(undefined);
              setRows(next);
            }
            go((next ?? rows).length && !wide ? "cart" : "sell");
          }} />
      ) : null}
    </>
  );
}
