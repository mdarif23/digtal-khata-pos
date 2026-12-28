import { Alert, AppState } from "react-native";
import { hardwareSession, type Outcome } from "../../platform/register/hardware";

export async function hardwareNotice(bn: boolean, title: string, request: Promise<Outcome>, drawer = false) {
  const sameSession = hardwareSession();
  const result = await request;
  if (!sameSession() || AppState.currentState !== "active") return;
  const t = (en: string, bangla: string) => bn ? bangla : en;
  const message = {
    accepted: drawer
      ? t("Drawer signal sent. Check that it opened once.", "ড্রয়ারের সংকেত পাঠানো হয়েছে। একবার খুলেছে কি না দেখুন।")
      : t("Sent to the Windows print queue. Check the paper before printing again.", "উইন্ডোজ প্রিন্ট কিউতে পাঠানো হয়েছে। আবার প্রিন্টের আগে কাগজ দেখুন।"),
    blocked: t("Output blocked. Check the paired Windows bridge and cashier permissions.", "অনুরোধ আটকে গেছে। উইন্ডোজ ব্রিজ ও ক্যাশিয়ারের অনুমতি দেখুন।"),
    label_offline: t("Label printer offline. Nothing sent. Check power, the USB cable and the Windows queue before retrying.",
      "লেবেল প্রিন্টার অফলাইন। লেবেল পাঠানো হয়নি। পাওয়ার, ইউএসবি সংযোগ ও উইন্ডোজ কিউ দেখুন।"),
    label_check: t("Label not sent. Check the printer light, cover, labels and Windows queue before retrying.",
      "লেবেল পাঠানো হয়নি। প্রিন্টারের আলো, ঢাকনা, লেবেল ও উইন্ডোজ কিউ দেখুন।"),
    offline: t("Printer offline. Check the printer connection.", "প্রিন্টার অফলাইন। সংযোগ দেখুন।"),
    jammed: t("Paper jam. Check the printer.", "কাগজ আটকে গেছে। প্রিন্টার দেখুন।"),
    paper_out: t("Out of paper. Reload and check the queue.", "কাগজ শেষ। কাগজ দিয়ে প্রিন্ট কিউ দেখুন।"),
    uncertain: t("Output unconfirmed. Check the counter and Windows queue before trying anything else.", "ফলাফল অনিশ্চিত। কাউন্টার ও উইন্ডোজ কিউ যাচাই করুন।"),
  }[result];
  Alert.alert(title, message + (drawer ? t(" Payment saved. Do not charge again.", " পেমেন্ট সংরক্ষিত। আবার টাকা নেবেন না।") : ""));
}
