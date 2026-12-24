import { Text } from "react-native";
import { redemptionPoints, type TradeForm } from "@ezpos/pos-core";
import { ui, Field } from "../ui";
import { SalesCredit } from "../SalesCredit";
import { TenderOptions } from "../TenderOptions";
import type { TradeProps, TradeState } from "./useTrade";

type Props = Pick<TradeProps, "busy" | "basket" | "lineNames" | "customerName"> & {
  state: TradeState;
  form: TradeForm;
};
export function TenderEntry({ state, form, busy, basket, customerName, lineNames }: Props) {
  const { t, rights, patch, tender, pricing, checkPrices, labels, cash } = state;
  return (
    <>
      {rights?.commission && <SalesCredit team={rights.commission} choice={form.staff}
        t={t} busy={busy} onChange={staff=>patch({staff})}
        labels={basket.items.map((i,index)=>(index+1)+". "+(lineNames?.[index] ?? "#"+i.variantId)+" × "+i.quantity)}/>}
      {form.action === "tenders" && !!basket.customerId && <Text style={ui.detail}>
        {t("Customer", "গ্রাহক")} · {customerName} #{basket.customerId}
      </Text>}
      {tender && rights && <TenderOptions t={t} busy={busy} form={form} basket={basket}
        rights={rights} preview={pricing} patch={patch} check={checkPrices}/>}
      {form.action !== "tenders" && <>
      {form.action === "store_credit" || form.action === "loyalty_points" ? (
        <Text style={ui.detail}>{t("Deduct from customer","গ্রাহকের ব্যালেন্স থেকে কাটুন")} · {customerName} #{basket.customerId}</Text>
      ) : null}
      {rights?.split ? (
        <Field
          label={t("Cash portion (optional)", "নগদ অংশ (ঐচ্ছিক)")}
          value={form.amount}
          editable={!busy}
          keyboardType="decimal-pad"
          onChangeText={(amount) => patch({ amount })}
        />
      ) : null}
      <Text style={ui.heading}>
        {labels[form.action]} · {tender ? (tender.balance == null ? t("Check amounts", "পরিমাণ যাচাই করুন") : tender.balance.toFixed(2)) :
          (basket.total - cash).toFixed(2)}
      </Text>
      {form.action === "loyalty_points" && rights?.redemption ? (
        <Text style={ui.label}>
          {redemptionPoints(basket.total,cash,rights.redemption)} {t("points","পয়েন্ট")}
          {" · "}{t("Value per point","প্রতি পয়েন্টের মূল্য")} {rights.redemption.rate}
          {" · "}{t("Minimum","সর্বনিম্ন")} {rights.redemption.min}
          {rights.redemption.max != null && " · " + t("Maximum","সর্বোচ্চ") + " " + rights.redemption.max}
        </Text>
      ) : null}
      </>}
    </>
  );
}
