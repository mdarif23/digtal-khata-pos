import { Text, View } from "react-native";
import {
  returnCategories, returnDispositions,
  type CollectionMethod, type ExchangePreview, type Original, type RefundMethod,
  type ReturnCategory, type ReturnDisposition, type TradeForm,
} from "@ezpos/pos-core";
import { settlement } from "../platform/reversal";
import { Button, Field, ui } from "./ui";

type Translate = (en: string, bn: string) => string;

export function reviewNotice(original: Original, action: TradeForm["action"], t: Translate) {
  switch (original.review) {
    case "delivery":
      return t(
        "Ask a manager to check delivery status, fees and the original receipt in the web POS before reversing this sale.",
        "ফেরতের আগে ম্যানেজারকে ওয়েব পিওএসে ডেলিভারির অবস্থা, ফি ও মূল রসিদ যাচাই করতে বলুন।",
      );
    case "allocation":
      return t(
        "Ask a manager to reconcile the previous exchange credit in the web POS. Do not pay out any unallocated balance.",
        "ম্যানেজারকে ওয়েব পিওএসে আগের বদলের ক্রেডিট মেলাতে বলুন। অমীমাংসিত টাকা ফেরত দেবেন না।",
      );
    case "tender":
      return t(
        "Ask a manager to check the original payments and refunds in the web POS before issuing a refund.",
        "ফেরত দেওয়ার আগে ম্যানেজারকে ওয়েব পিওএসে মূল পেমেন্ট ও ফেরতের হিসাব যাচাই করতে বলুন।",
      );
  }
  if (original.review || (action === "void" && !original.canVoid))
    return t(
      "This sale cannot be reversed here. Ask a manager to review the original invoice in the web POS.",
      "এখানে এই বিক্রয় বাতিল করা যাবে না। ম্যানেজারকে ওয়েব পিওএসে মূল চালান যাচাই করতে বলুন।",
    );
}

type Props = {
  t: Translate;
  form: TradeForm;
  original: Original;
  preview?: ExchangePreview;
  busy: boolean;
  patch: (change: Partial<TradeForm>) => void;
  revise: (change: Partial<TradeForm>) => void;
  check: () => void;
};

export function ReversalOptions({t, form, original, preview, busy, patch, revise, check}: Props) {
  const categories: Record<ReturnCategory, string> = {
    customer_request: t("Customer request", "গ্রাহকের অনুরোধ"),
    wrong_item: t("Wrong item", "ভুল পণ্য"),
    damaged: t("Damaged item", "ক্ষতিগ্রস্ত পণ্য"),
    quality_issue: t("Quality issue", "মানের সমস্যা"),
    other: t("Other", "অন্যান্য"),
  };
  const dispositions: Record<ReturnDisposition, string> = {
    restock: t("Restock", "মজুদে ফেরত"),
    inspection: t("Inspection", "পরীক্ষা"),
    damaged: t("Damaged", "ক্ষতিগ্রস্ত"),
  };
  const methods: Record<RefundMethod | CollectionMethod, string> = {
    original_tenders: t("Original tenders", "মূল পেমেন্ট পদ্ধতি"),
    original_payment: t("Original payment", "মূল পেমেন্টে ফেরত"),
    store_credit: t("Store credit", "স্টোর ক্রেডিট"),
    cash: t("Cash", "নগদ"),
    card: t("External card", "বাহ্যিক কার্ড"),
    bangla_qr: t("External Bangla QR", "বাহ্যিক বাংলা কিউআর"),
  };
  const {refunds, collections, unavailable} = settlement(original, form.action, preview);
  const external = form.collectionMethod && form.collectionMethod !== "cash";
  const choose = (label: string, active: boolean, select: () => void, disabled = false) => (
    <Button key={label} title={(active ? "✓ " : "") + label} quiet={!active} disabled={busy || disabled} onPress={select} />
  );
  return (
    <>
      <View style={ui.card}>
        <Text style={ui.label}>{t("Reason category", "কারণের ধরন")}</Text>
        <View style={ui.wrap}>
          {returnCategories.map(category => choose(categories[category], form.category === category, () =>
            revise({ category, ...(category === "damaged" && {disposition: "damaged"}) })
          ))}
        </View>
        <Text style={ui.label}>{t("Stock handling for all selected items", "নির্বাচিত সব পণ্যের মজুদ ব্যবস্থা")}</Text>
        <View style={ui.wrap}>
          {returnDispositions.map(disposition => choose(dispositions[disposition], form.disposition === disposition,
            () => revise({ disposition }), form.category === "damaged" && disposition === "restock"))}
        </View>
        <Text style={ui.detail}>
          {form.disposition === "restock"
            ? t("Only restock items ready for sale.", "শুধু বিক্রয়যোগ্য পণ্য মজুদে ফেরত দিন।")
            : t("Keep these items separate from sellable stock.", "এই পণ্যগুলো বিক্রয়যোগ্য মজুদ থেকে আলাদা রাখুন।")}
        </Text>
      </View>
      {form.action === "exchange" && (
        <Button title={t("Preview exchange", "বদলের হিসাব দেখুন")} quiet={!!preview} disabled={busy} onPress={check} />
      )}
      {preview && (
        <View style={ui.card}>
          <Text style={ui.detail}>{t("Returned goods", "ফেরত পণ্য")} · {preview.returnTotal.toFixed(2)}</Text>
          <Text style={ui.detail}>{t("Replacement total", "নতুন পণ্যের মোট")} · {preview.replacementTotal.toFixed(2)}</Text>
          <Text style={ui.heading}>
            {preview.difference === 0
              ? t("No payment due", "কোনো লেনদেন নেই")
              : (preview.difference > 0 ? t("Collect", "নিন") : t("Refund", "ফেরত দিন")) +
                " · " + Math.abs(preview.difference).toFixed(2)}
          </Text>
        </View>
      )}
      {unavailable && (
        <Text style={ui.error}>{t(
          "No eligible payment method. Ask a manager to review the invoice in the web POS.",
          "উপযুক্ত পেমেন্ট পদ্ধতি নেই। ম্যানেজারকে ওয়েব পিওএসে চালান যাচাই করতে বলুন।",
        )}</Text>
      )}
      {refunds.length > 0 && (
        <View style={ui.card}>
          <Text style={ui.label}>{t("Refund destination", "ফেরতের পদ্ধতি")}</Text>
          <View style={ui.wrap}>
            {refunds.map(refundMethod => choose(methods[refundMethod], form.refundMethod === refundMethod,
              () => patch({refundMethod, pin: ""})))}
          </View>
        </View>
      )}
      {collections.length > 0 && (
        <View style={ui.card}>
          <Text style={ui.label}>{t("Collect by", "গ্রহণের পদ্ধতি")}</Text>
          <View style={ui.wrap}>
            {collections.map(collectionMethod => choose(methods[collectionMethod], form.collectionMethod === collectionMethod,
              () => patch({collectionMethod, reference: "", externalConfirmed: false, pin: ""})))}
          </View>
          {external && (
            <>
              <Text style={ui.detail}>{t(
                "Check the amount and successful payment on the external terminal. This app only records the payment. Never enter card details.",
                "বাহ্যিক টার্মিনালে অঙ্ক ও সফল পেমেন্ট যাচাই করুন। এই অ্যাপ শুধু পেমেন্ট নথিভুক্ত করে। কার্ডের তথ্য দেবেন না।",
              )}</Text>
              <Field label={t("Transaction reference", "লেনদেনের রেফারেন্স")} value={form.reference ?? ""}
                maxLength={80} editable={!busy}
                onChangeText={reference => patch({reference, externalConfirmed: false, pin: ""})} />
              <Button disabled={busy || (form.reference?.trim().length ?? 0) < 3}
                title={(form.externalConfirmed ? "✓ " : "") + t("I verified the external payment", "বাহ্যিক পেমেন্ট যাচাই করেছি") + " · " + preview?.difference.toFixed(2)}
                quiet={!form.externalConfirmed} onPress={() => patch({externalConfirmed: !form.externalConfirmed, pin: ""})} />
            </>
          )}
        </View>
      )}
    </>
  );
}
