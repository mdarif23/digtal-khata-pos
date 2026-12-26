import { useLayoutEffect, useRef, useState } from "react";
import { Alert, AppState, Modal, Text, TextInput, View } from "react-native";
import { keyboardScan } from "../../platform/register/keyboardScan";
import { Button, ui } from "../ui";

type Props = {
  bn: boolean;
  busy: boolean;
  target: "product" | "tracking";
  onRead: (code: string) => void;
};

export function KeyboardScanner({ bn, busy, target, onRead }: Props) {
  const t = (en: string, bangla: string) => bn ? bangla : en;
  const input = useRef<TextInput>(null);
  const [session, setSession] = useState<ReturnType<typeof keyboardScan>>();
  useLayoutEffect(() => () => session?.cancel(), [session]);
  const title = t("USB or Bluetooth scanner", "ইউএসবি বা ব্লুটুথ স্ক্যানার");
  if (!session) return (
    <Button quiet title={title} disabled={busy} onPress={() => setSession(keyboardScan(target))} />
  );
  function close() {
    session?.cancel();
    setSession(undefined);
  }
  return (
    <Modal visible onShow={() => input.current?.focus()} onRequestClose={close}>
      <View style={[ui.frame, { justifyContent: "center" }]}>
        <View style={ui.content}>
          <Text style={ui.heading}>{title}</Text>
          <Text style={ui.detail}>{t(
            "Scan one code with a connected keyboard scanner set to send Enter. Review the match before adding it.",
            "সংযুক্ত কিবোর্ড স্ক্যানারে Enter চালু করে একটি কোড স্ক্যান করুন। যোগ করার আগে ফলাফল মিলিয়ে নিন।",
          )}</Text>
          <TextInput
            ref={input}
            style={ui.input}
            accessibilityLabel={t("Scanned code", "স্ক্যান করা কোড")}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            importantForAutofill="no"
            showSoftInputOnFocus={false}
            submitBehavior="submit"
            maxLength={session.maxLength}
            onSubmitEditing={({ nativeEvent }) => {
              const code = session.submit(nativeEvent.text);
              if (code === undefined) return;
              close();
              if (busy || AppState.currentState !== "active") return;
              if (code === null) {
                Alert.alert(t("Scan ignored", "স্ক্যান গ্রহণ করা হয়নি"), t(
                  "Previous results are unchanged. Open the scanner and scan one code ending with Enter.",
                  "আগের ফলাফল অপরিবর্তিত আছে। স্ক্যানার খুলে Enter সহ একটি কোড স্ক্যান করুন।",
                ));
                return;
              }
              onRead(code);
            }}
          />
          <Button quiet title={t("Cancel scan", "স্ক্যান বন্ধ")} onPress={close} />
        </View>
      </View>
    </Modal>
  );
}
