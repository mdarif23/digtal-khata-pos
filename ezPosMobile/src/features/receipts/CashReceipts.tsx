import { Share, Text, View } from "react-native";
import { type Receipt, receiptText } from "../../platform/cash";
import { Button, ui } from "../ui";

type Props = {
  bn: boolean;
  busy: boolean;
  receipt?: Receipt;
  recent: Receipt[];
  open: (receipt: Receipt) => void;
  list: () => void;
  back: () => void;
  run: (work: () => Promise<void>) => Promise<void>;
};
const money = (n: number) => Number(n).toFixed(2);

export function CashReceipts({ bn, busy, receipt, recent, open, list, back, run }: Props) {
  const t = (en: string, bangla: string) => (bn ? bangla : en);
  const button = (
    title: string,
    action: () => void,
    quiet = false,
    disabled = false,
  ) => (
    <Button
      title={title}
      onPress={action}
      quiet={quiet}
      disabled={busy || disabled}
    />
  );
  if (!receipt) return (
    <>
      <Text style={ui.heading}>{t("Recent cash receipts", "সাম্প্রতিক নগদ রসিদ")}</Text>
      <Text style={ui.detail}>
        {t("Your last 20 connected cash payments on this register.", "এই রেজিস্টারে আপনার শেষ ২০টি অনলাইন নগদ পেমেন্ট।")}
      </Text>
      {button(t("Return to register", "রেজিস্টারে ফিরুন"), back, true)}
      {recent.map((r) => (
        <Button key={r.key} quiet
          title={r.invoice + " · " + r.currency + " " + money(r.total) + "\n" + new Date(r.date).toLocaleString()}
          onPress={() => open(r)} />
      ))}
    </>
  );
  return (
    <>
      <Text style={ui.title}>{t("Paid receipt", "পরিশোধিত রসিদ")}</Text>
      <View style={ui.card}>
        <Text selectable style={ui.heading}>
          {receiptText(receipt, bn)}
        </Text>
      </View>
      {recent.length ? button(t("Back to receipts", "রসিদ তালিকায় ফিরুন"), list, true) : null}
      {button(t("Share receipt", "রসিদ শেয়ার"), () =>
        run(async () => {
          await Share.share({ message: receiptText(receipt, bn) });
        }),
      )}
      {button(
        t("Return to register", "রেজিস্টারে ফিরুন"),
        back,
        true,
      )}
    </>
  );
}
