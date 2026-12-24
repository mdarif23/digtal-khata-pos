import type { TradeReceipt } from "@ezpos/pos-core";
import { View, Text } from "react-native";
import { ui } from "../ui";
import { Code } from "./PaymentCode";

type Props = {
  receipt: TradeReceipt;
  pending: boolean;
  labels: Record<TradeReceipt["action"], string>;
  t: (en: string, bn: string) => string;
};
export function TradeResult({ receipt: r, pending, labels, t }: Props) {
  return (
    <View style={ui.card}>
      <Text style={ui.heading}>
        {r.action === "tenders" ? t("Payment", "পেমেন্ট") : labels[r.action]} · {r.status}
      </Text>
      {r.invoice ? (
        <Text selectable style={ui.heading}>
          {r.invoice}
          {r.replacement ? " → " + r.replacement : ""}
        </Text>
      ) : null}
      {r.total != null ? (
        <Text style={ui.detail}>
          {t("Total", "মোট")} {r.total.toFixed(2)} · {t("Cash", "নগদ")}{" "}
          {r.cash?.toFixed(2)} ·{" "}
          {r.redeemed != null
            ? t("Redeemed", "ব্যবহৃত") + " " + r.redeemed.toFixed(2) +
              (r.points != null ? " · " + r.points + t(" points"," পয়েন্ট") : "")
            : r.due != null
            ? t("Due", "বাকি") + " " + r.due.toFixed(2)
            : t("Provider", "প্রদানকারী") +
              " " +
              r.providerAmount?.toFixed(2)}
        </Text>
      ) : null}
      {r.tenders?.filter(row => row.method !== "due").map(row => <Text style={ui.detail} key={row.method}>
        {row.method === "gift_card" ? t("Gift card","গিফট কার্ড") :
          row.method === "store_credit" ? t("Store credit","স্টোর ক্রেডিট") : t("Loyalty","লয়্যালটি")} · {row.amount.toFixed(2)}
      </Text>)}
      {r.cashOut != null ? (
        <Text style={ui.detail}>
          {t("Cash out", "নগদ প্রদান")} {r.cashOut.toFixed(2)} ·{" "}
          {t("Due reduced", "বাকি কমেছে")}{" "}
          {(r.receivableReduction ?? 0).toFixed(2)} ·{" "}
          {t("Electronic", "ইলেকট্রনিক")} {(r.electronic ?? 0).toFixed(2)}
        </Text>
      ) : null}
      {r.difference != null ? (
        <Text style={ui.detail}>
          {t("Difference", "পার্থক্য")} {r.difference.toFixed(2)}
        </Text>
      ) : null}
      {!!r.storeCredit && <Text style={ui.detail}>{t("Store credit issued", "প্রদত্ত স্টোর ক্রেডিট")} · {r.storeCredit.toFixed(2)}</Text>}
      {!!r.cashIn && <Text style={ui.detail}>{t("Cash received", "নগদ গ্রহণ")} · {r.cashIn.toFixed(2)}</Text>}
      {!!r.externalIn && <Text style={ui.detail}>
        {r.collectionMethod === "card" ? t("External card", "বাহ্যিক কার্ড") : t("External Bangla QR", "বাহ্যিক বাংলা কিউআর")} · {r.externalIn.toFixed(2)}
      </Text>}
      {r.code && pending ? (
        <>
          <Text style={ui.label}>
            {r.action === "card"
              ? t(
                  "Customer scans to open secure card checkout",
                  "গ্রাহক স্ক্যান করে কার্ডে পরিশোধ করবেন",
                )
              : t(
                  "Scan with a Bangla QR app",
                  "বাংলা কিউআর অ্যাপে স্ক্যান করুন",
                )}
          </Text>
          <Code value={r.code} />
        </>
      ) : null}
      <Text selectable style={ui.detail}>
        {r.transactionId} {r.key}
      </Text>
    </View>
  );
}
