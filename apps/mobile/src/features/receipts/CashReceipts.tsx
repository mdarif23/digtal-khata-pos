import { Share, Text, View } from "react-native";
import * as Print from "expo-print";
import { type Receipt, receiptText, printCashCopy } from "../../platform/cash";
import { Button, ui } from "../ui";
import { hardwareNotice } from "../register/hardwareNotice";
import type { Outcome } from "../../platform/register/hardware";

type Props = {
  bn: boolean;
  busy: boolean;
  receipt?: Receipt;
  recent: Receipt[];
  readRecent: () => Receipt[];
  bridge?: (receipt: Receipt, copy: boolean) => Promise<Outcome>;
  open: (receipt: Receipt) => void;
  list: () => void;
  back: () => void;
  run: (work: () => Promise<void>) => Promise<void>;
};
const money = (n: number) => Number(n).toFixed(2);

export function CashReceipts({ bn, busy, receipt, recent, readRecent, bridge, open, list, back, run }: Props) {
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
      {bridge && !recent.length && button(t("Windows · original receipt · 80 mm", "উইন্ডোজ · মূল রসিদ · ৮০ মিমি"),
          () => run(() => hardwareNotice(bn, receipt.invoice, bridge(receipt, false))))}
      {bridge && button(t("Windows · print one copy · 80 mm", "উইন্ডোজ · একটি কপি প্রিন্ট · ৮০ মিমি"),
          () => run(() => hardwareNotice(bn, receipt.invoice, bridge(receipt, true))), true)}
      {button(t("Android · print cash copy · 80 mm", "অ্যান্ড্রয়েড · নগদ রসিদের কপি প্রিন্ট · ৮০ মিমি"), () =>
        run(() => printCashCopy(receipt, readRecent, bn, Print.printAsync)), true)}
      <Text style={ui.detail}>{t(
        "Choose the receipt printer and 80 mm paper in Android. Check the preview and collect the copy before printing again.",
        "অ্যান্ড্রয়েডে রসিদ প্রিন্টার ও ৮০ মিমি কাগজ বাছুন। প্রিভিউ দেখুন এবং আবার প্রিন্টের আগে কপি বের হয়েছে কি না দেখুন।",
      )}</Text>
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
