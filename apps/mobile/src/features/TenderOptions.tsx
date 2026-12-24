import { Text, View } from "react-native";
import {
  tenderState, type Basket, type PricingPreview, type TradeForm, type TradeRights,
} from "@ezpos/pos-core";
import { Button, Field, ui } from "./ui";

type Props = {
  t: (en: string, bn: string) => string;
  busy: boolean;
  form: TradeForm;
  basket: Basket;
  rights: TradeRights;
  preview: PricingPreview | undefined;
  patch: (change: Partial<TradeForm>) => void;
  check: () => void;
};

export function TenderOptions({t, busy, form, basket, rights, preview, patch, check}: Props) {
  const {canReview, reviewed, total, balance, credit, loyalty, due, gift, giftUsed, points} =
    tenderState(form, basket, rights, preview);
  const multiple = form.action === "tenders";
  const amount = (field: "giftAmount" | "creditAmount" | "loyaltyAmount" | "dueAmount" | "amount", label: string) =>
    <Field label={label} editable={!busy} keyboardType="decimal-pad" maxLength={12}
      value={form[field] ?? ""} onChangeText={v => patch({[field]: v})}/>;

  return <>
    {canReview && <View style={ui.card}>
      <Text style={ui.heading}>{t("Pricing and manager approval", "দাম ও ম্যানেজারের অনুমোদন")}</Text>
      <Field label={t("Manual VAT % (optional)", "ম্যানুয়াল ভ্যাট % (ঐচ্ছিক)")} editable={!busy}
        keyboardType="decimal-pad" maxLength={6} value={form.vatPercent ?? ""}
        onChangeText={vatPercent => patch({vatPercent})}/>
      {basket.items.some(i => i.priceOverride) && <Button quiet disabled={busy}
        title={(form.clearance ? "✓ " : "") + t("Clearance for all overridden prices", "সব পরিবর্তিত দামে ক্লিয়ারেন্স")}
        onPress={() => patch({clearance: !form.clearance})}/>}
      {form.markdownId ? <Button quiet disabled={busy} onPress={() => patch({markdownId: 0})}
        title={t("Remove batch offer", "ব্যাচের অফার সরান") + " #" + form.markdownId}/> : null}
      <Button quiet disabled={busy} onPress={check} title={t("Review prices and VAT", "দাম ও ভ্যাট যাচাই")}/>
      {reviewed && preview ? <>
        <Text style={ui.detail}>{t("Review expires in five minutes.", "যাচাই পাঁচ মিনিট কার্যকর থাকবে।")}</Text>
        <Text style={ui.heading}>{t("Reviewed total", "যাচাইকৃত মোট")} {total.toFixed(2)}
          {" · "}{t("VAT", "ভ্যাট")} {preview.vat.toFixed(2)}
          {preview.usesTaxRules ? " · " + t("Business tax rules apply", "প্রতিষ্ঠানের করবিধি প্রযোজ্য") : ""}</Text>
        {preview.markdown && !form.markdownId && <Button quiet disabled={busy}
          onPress={() => patch({markdownId: preview.markdown!.id})}
          title={t("Apply batch offer", "ব্যাচের অফার প্রয়োগ") + " · " + preview.markdown.price.toFixed(2)}/>}
        <Text style={ui.detail}>{preview.belowMinimum
          ? t("Below minimum price. Manager approval required.", "সর্বনিম্ন দামের নিচে। ম্যানেজারের অনুমোদন আবশ্যক।")
          : t("For a price, discount or credit exception, enter the reason and a manager PIN.",
            "দাম, ছাড় বা বাকির বিশেষ অনুমোদনের জন্য কারণ ও ম্যানেজারের পিন দিন।")}</Text>
      </> : <Text style={ui.detail}>{form.vatPercent !== undefined
        ? t("Review the new total before entering payment.", "পেমেন্টের আগে নতুন মোট যাচাই করুন।")
        : t("Review for a batch offer, manual VAT or manager approval.", "ব্যাচ অফার, ম্যানুয়াল ভ্যাট বা অনুমোদনের জন্য যাচাই করুন।")}</Text>}
    </View>}
    {multiple && <>
      <Text style={ui.heading}>{t("Total to allocate", "মোট পরিমাণ")} · {total.toFixed(2)}</Text>
      <Text style={ui.detail}>{rights.split
        ? t("Leave unused amounts blank. Use separate verified checkout for card or QR.",
          "অব্যবহৃত ঘর ফাঁকা রাখুন। কার্ড বা কিউআরের জন্য আলাদা যাচাইকৃত পেমেন্ট ব্যবহার করুন।")
        : t("Use one payment method.", "একটি পেমেন্ট মাধ্যম ব্যবহার করুন।")}</Text>
      {gift && amount("giftAmount", t("Gift card amount", "গিফট কার্ডের পরিমাণ"))}
      {gift && giftUsed && <Field label={t("Gift card code", "গিফট কার্ড কোড")} editable={!busy}
        secureTextEntry autoComplete="off" importantForAutofill="no" maxLength={32}
        value={form.giftCode ?? ""} onChangeText={giftCode => patch({giftCode})}/>}
      {(rights.split || reviewed) && amount("amount", t("Cash amount", "নগদ পরিমাণ"))}
      {credit && amount("creditAmount", t("Store credit amount", "স্টোর ক্রেডিটের পরিমাণ"))}
      {loyalty && amount("loyaltyAmount", t("Loyalty value", "পয়েন্টের মূল্য"))}
      {loyalty && !!form.loyaltyAmount && <Text style={ui.detail}>{points} {t("points", "পয়েন্ট")} · {t("Value per point", "প্রতি পয়েন্টের মূল্য")} {rights.redemption?.rate}</Text>}
      {due && amount("dueAmount", t("Leave due", "বাকি রাখুন"))}
      <Text accessibilityLiveRegion="polite" style={ui.heading}>{balance == null ? t("Check amounts", "পরিমাণ যাচাই করুন") :
        balance < 0 ? t("Over by ", "অতিরিক্ত ") + (-balance).toFixed(2) : t("Remaining ", "অবশিষ্ট ") + balance.toFixed(2)}</Text>
    </>}
    {reviewed && <>
      <Text style={ui.detail}>{t(
        "Your PIN approves all applicable exceptions on this purchase, including discount, minimum price and credit limit. Credit approval requires the Manage customer credit permission (customers.manage_credit).",
        "এই কেনাকাটার ছাড়, সর্বনিম্ন মূল্য ও বাকির সীমাসহ সব প্রযোজ্য ব্যতিক্রম আপনার পিনে অনুমোদিত হবে। বাকির অনুমোদনের জন্য গ্রাহকের ক্রেডিট পরিচালনার অনুমতি (customers.manage_credit) আবশ্যক।",
      )}</Text>
      <Field label={t("Approval reason", "অনুমোদনের কারণ")} editable={!busy} maxLength={180} value={form.pricingReason ?? ""}
        onChangeText={pricingReason => patch({pricingReason})}/>
      <Field label={t("Manager user ID (blank for current manager)", "ম্যানেজারের আইডি (বর্তমান ম্যানেজারের জন্য ফাঁকা রাখুন)")}
        editable={!busy} autoComplete="off" keyboardType="number-pad" maxLength={12}
        value={form.pricingManagerId ?? ""} onChangeText={pricingManagerId => patch({pricingManagerId})}/>
      <Field label={t("Pricing manager PIN", "মূল্য অনুমোদনের ম্যানেজার পিন")} editable={!busy} secureTextEntry
        autoComplete="off" importantForAutofill="no" maxLength={8} keyboardType="number-pad"
        value={form.pricingPin ?? ""} onChangeText={pricingPin => patch({pricingPin})}/>
    </>}
  </>;
}
