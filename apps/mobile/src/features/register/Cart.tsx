import { Alert, Text, View } from "react-native";
import { adjust, hasTracking, trackingLabel } from "../../platform/cash";
import { ui } from "../ui";
import type { RegisterView } from "./view";

export function Cart({ model, button, back, chooseCustomer, basketTools, offerButton }: RegisterView & {
  back: React.ReactNode;
  chooseCustomer: React.ReactNode;
  basketTools: React.ReactNode;
  offerButton: React.ReactNode;
}) {
  const {
    api, t, page, counter, slots, draftStatus, state, setValue, rows, setRows, pricing,
    extras, zones, setZones, hasExtras, adjusted, discountLabel, tracked, pick, setEditing,
    customer, setCustomer, setName, setQuote, shift, go, run, viewCustomer, money,
  } = model;
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.heading}>
        {t("Basket", "ঝুড়ি")} · {rows.length}
      </Text>
      {!!rows.length && draftStatus && draftStatus!=="failed" && <Text style={ui.detail}>
        {draftStatus==="saved" ? t("Unpaid draft saved on this register.","বকেয়া ঝুড়ি এই রেজিস্টারে সংরক্ষিত।") :
          t("Local draft unavailable for this basket. Use Hold before leaving.","এই ঝুড়ি ফোনে সংরক্ষণ করা যায় না। বের হওয়ার আগে হোল্ড করুন।")}
      </Text>}
      {rows.map((r) => (
        <View style={ui.card} key={r.variantId + ":" + r.unit.id}>
          <Text style={ui.label}>{r.name}</Text>
          {r.soldByWeight && <Text style={ui.detail}>{t("Sold by weight","ওজন অনুযায়ী বিক্রি")} · {r.unit.label}</Text>}
          {r.priceOverride && <Text style={ui.detail}>{t("Unit price","একক মূল্য")} · {money(r.priceOverride.unitPrice)} · {r.priceOverride.reason}</Text>}
          {r.discount && <Text style={ui.detail}>{t("Line discount","পণ্যের ছাড়")} · {discountLabel(r.discount)}</Text>}
          {hasTracking(r) ? <>
            <Text style={ui.detail}>{trackingLabel(r)}</Text>
            {button(r.quantity+" "+r.unit.label+" · "+t("Edit selection","নির্বাচন বদলান"),()=>pick({
              id:r.variantId,name:r.name,sku:null,barcode:null,price:0,packs:r.unit.id?[r.unit]:[],unit:r.unit.id?t("pieces","পিস"):r.unit.label,
              tracking:r.batchId?"batch":"serial",
            }),true)}
          </> : <View style={ui.row}>
            {button("−", () => setRows((old) => adjust(old, r, -1)), true)}
            <View style={{ flex: 1 }}>
              {button(r.quantity + " " + r.unit.label + " · " + t("Edit", "বদলান"), () => {
                setEditing(r);
                go("quantity");
                setValue(String(r.quantity));
              }, true)}
            </View>
            {button("+", () => setRows((old) => adjust(old, r, 1)), true, r.quantity >= 99999)}
          </View>}
        </View>
      ))}
      {pricing.discount && <Text style={ui.label}>{t("Basket discount","ঝুড়ির ছাড়")} · {discountLabel(pricing.discount)}</Text>}
      {pricing.couponCode && <Text style={ui.label}>{t("Coupon","কুপন")} · {pricing.couponCode}</Text>}
      {state?.pricing && !api.disconnected && rows.length>0 && button(t("Edit basket","ঝুড়ি সম্পাদনা"),()=>go("editBasket"),true)}
      {offerButton}
      {chooseCustomer}
      {state?.delivery && shift && !api.disconnected && !!rows.length &&
        button(t("Delivery and charges","ডেলিভারি ও চার্জ"),()=>run(async()=>{
          setZones(await api.zones(shift.id));
          go("delivery");
        }),true)}
      {extras.delivery && <Text style={ui.label}>{t("Delivery","ডেলিভারি")} · {zones.find(z=>z.id===extras.delivery?.zoneId)?.name} · {extras.delivery.name}</Text>}
      {extras.charges?.map((c,i)=><Text key={i} style={ui.label}>{c.label} · {money(c.amount)}</Text>)}
      {hasExtras && <Text style={ui.detail}>{t("Review delivery and charges before payment.","পেমেন্টের আগে ডেলিভারি ও চার্জ যাচাই করুন।")}</Text>}
      {customer && state?.customerLookup && shift && !api.disconnected &&
        button(t("Balances and Buy again","ব্যালেন্স ও আবার কিনুন"),()=>viewCustomer(),true)}
      {button(
        t("Review payment", "পেমেন্ট যাচাই"),
        () =>
          run(async () => {
            const q = await api.quote(shift!.id, customer?.id ?? null, rows, pricing, extras);
            setQuote(q);
            go("cash");
          }),
        false,
        !rows.length,
      )}
      {rows.length || page === "cart" ? basketTools : null}
      {!adjusted && !tracked && state?.handoff &&
      rows.length > 0 &&
      !customer &&
      !counter.link &&
      !counter.pending
        ? button(
            t("Send to Windows counter", "উইন্ডোজ কাউন্টারে পাঠান"),
            () =>
              run(async () => {
                try {
                  await api.counter.hold(rows);
                } catch (error) {
                  if (api.counter.read().pending) {
                    setRows([]);
                    go("counter");
                  }
                  throw error;
                }
                setRows([]);
                go("counter");
              }),
            true,
          )
        : null}
      {!adjusted && !tracked && state?.offline &&
      !slots.some((slot) => slot.state === "request") &&
      rows.length > 0 &&
      !customer &&
      rows.every((r) => r.unit.id === null)
        ? button(
            t("Reserve one offline basket", "অফলাইনের জন্য একটি ঝুড়ি বরাদ্দ"),
            () =>
              run(async () => {
                try {
                  await api.reserve(shift!.id, rows);
                } catch (error) {
                  if (api.slots().some((slot) => slot.state === "request")) {
                    setRows([]);
                    go("offline");
                  }
                  throw error;
                }
                setRows([]);
                go("offline");
              }),
            true,
          )
        : null}
      {rows.length ? button(t("Clear basket", "ঝুড়ি খালি করুন"), () =>
        Alert.alert(t("Clear basket?", "ঝুড়ি খালি করবেন?"),
          t("Remove all items and the selected customer?", "সব পণ্য ও নির্বাচিত গ্রাহক মুছবেন?"), [
            { text: t("Cancel", "বাতিল"), style: "cancel" },
            { text: t("Clear", "মুছুন"), style: "destructive", onPress: () => {
              setRows([]);
              setQuote(undefined);
              setCustomer(null);
              setName("");
              go("sell");
            } },
          ]), true) : null}
      {page === "cart" ? back : null}
    </View>
  );
}
