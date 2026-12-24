import { Pad } from "../Pad";
import { Text, View } from "react-native";
import { hasTracking, trackingLabel, amount } from "../../platform/cash";
import { ui } from "../ui";
import type { RegisterView } from "./view";

export function CashReview({ model, button }: RegisterView) {
  const {
    api, summary, t, page, state, value, setValue, rows, extras, hasExtras, specialLines,
    tracked, customer, quote, change, go, run, confirmed, money,
  } = model;
  return (
    <>
      {page==="cash" && quote && state?.deskTools && !api.disconnected
        ? button(t("Customer display","ক্রেতার ডিসপ্লে"),()=>go("desk"),true):null}
      {page === "cash" && quote ? (
        <>
          <Text style={ui.heading}>
            {t("Review payment", "পেমেন্ট যাচাই")} ·{" "}
            {customer?.name ?? t("Walk-in", "সাধারণ ক্রেতা")}
          </Text>
          <View style={ui.card}>
            {rows.map((r) => (
              <Text style={ui.detail} key={r.variantId + ":" + r.unit.id}>
                {r.name} × {r.quantity} {r.unit.label}
                {hasTracking(r) ? " · "+trackingLabel(r) : ""}
                {r.priceOverride ? " · "+money(r.priceOverride.unitPrice)+" / "+r.unit.label : ""}
              </Text>
            ))}
            {quote.subtotal != null ? (
              <Text style={ui.label}>{t("Subtotal", "উপমোট")} {money(quote.subtotal)}</Text>
            ) : null}
            {quote.itemDiscount ? <Text style={ui.detail}>{t("Line discounts","পণ্যের ছাড়")} −{money(quote.itemDiscount)}</Text>:null}
            {quote.cartDiscount ? <Text style={ui.detail}>{t("Basket discount","ঝুড়ির ছাড়")} −{money(quote.cartDiscount)}</Text>:null}
            {quote.promotions?.map(p=><Text key={p.id} style={ui.detail}>{p.name} · −{money(p.amount)}</Text>)}
            {quote.coupon && <Text style={ui.detail}>{quote.coupon.code} · −{money(quote.coupon.discountAmount)}</Text>}
            {quote.nearMisses?.slice(0,3).map(p=><Text key={p.name} style={ui.detail}>{p.name} · {p.reason}</Text>)}
            {quote.discount != null && quote.discount > 0 ? (
              <Text style={ui.label}>{t("Discount", "ছাড়")} −{money(quote.discount)}</Text>
            ) : null}
            <Text style={ui.label}>
              {t("VAT", "ভ্যাট")} {money(quote.vat)}
            </Text>
            {quote.charges?.map((c,i)=><Text key={i} style={ui.label}>{c.label} · {money(c.amount)}</Text>)}
            {quote.deliveryFee!=null && extras.delivery && <>
              <Text style={ui.label}>{t("Delivery","ডেলিভারি")} · {money(quote.deliveryFee)}</Text>
              <Text style={ui.detail}>{extras.delivery.name} · {extras.delivery.phone} · {extras.delivery.address}</Text>
            </>}
            <Text style={ui.title}>
              {t("Total", "মোট")} · {summary.currency} {money(quote.total)}
            </Text>
          </View>
          {(!(hasExtras || specialLines || tracked) || state?.advanced) && state?.trade &&
            (!tracked || !rows.some(r=>r.priceOverride) || state.priceOverride)
            ? button(
                quote.reviewRequired ? t("Continue to manager review", "ম্যানেজারের যাচাইয়ে যান") :
                extras.delivery ? t("More payments","অন্যান্য পেমেন্ট") : t("More payments and exchange", "অন্যান্য পেমেন্ট ও বদল"),
                () => go("trade"),
              )
            : null}
          {quote.reviewRequired ? <Text style={ui.error}>{t(
            "Manager review required. Check prices before accepting payment.",
            "ম্যানেজারের অনুমোদন আবশ্যক। পেমেন্টের আগে দাম যাচাই করুন।",
          )}</Text> : <>
          <View style={[ui.row, { justifyContent: "space-between" }]}>
            <Text style={ui.label}>{t("Cash received", "নগদ গ্রহণ")}</Text>
            {button(
              t("Exact cash", "সমপরিমাণ"),
              () => setValue(money(quote.total)),
              true,
            )}
          </View>
          <Pad value={value} setValue={setValue} />
          <Text style={ui.heading}>
            {change < 0 ? t("Remaining", "বাকি") : t("Change", "ফেরত")} ·{" "}
            {money(Math.abs(change) / 100)}
          </Text>
          {button(
            t("Confirm cash payment", "নগদ পেমেন্ট নিশ্চিত করুন"),
            () =>
              run(async () => {
                confirmed(await api.charge(quote, amount(value)));
              }),
            false,
            change < 0 || !value,
          )}
          </>}
          {button(t("Edit basket", "ঝুড়ি পরিবর্তন"), () => go("cart"), true)}
        </>
      ) : null}
    </>
  );
}
