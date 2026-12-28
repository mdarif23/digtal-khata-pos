import { useLayoutEffect, useRef, useState } from "react";
import { AppState, Modal, Text, View } from "react-native";
import { CameraView } from "expo-camera";
import { productScan } from "../../platform/register/productScan";
import { Button, ui } from "../ui";

type Props = {
  bn: boolean;
  enabled: boolean;
  onCancel: () => void;
  onError: () => void;
  onRead: (code: string) => void;
};

const formats = ["ean13", "ean8", "upc_a", "upc_e", "code128", "code39", "itf14"] as const;

export function ProductCamera({ bn, enabled, onCancel, onError, onRead }: Props) {
  const session = useRef<ReturnType<typeof productScan> | null>(null);
  const [hint, setHint] = useState<"aim" | "wait" | "changed" | "invalid">("aim");
  useLayoutEffect(() => {
    session.current = productScan();
    const sub = AppState.addEventListener("change", state => {
      if (state !== "active") {
        session.current?.reset();
        setHint("aim");
      }
    });
    return () => {
      sub.remove();
      session.current?.cancel();
      session.current = null;
    };
  }, []);

  const t = (en: string, bangla: string) => bn ? bangla : en;
  function cancel() {
    session.current?.cancel();
    onCancel();
  }

  return (
    <Modal visible onRequestClose={cancel}>
      <View style={ui.frame}>
        <View style={[ui.content, { flex: 1, justifyContent: "center" }]}>
          <CameraView
            style={{ flex: 1, maxHeight: 440 }}
            barcodeScannerSettings={{ barcodeTypes: [...formats] }}
            onMountError={() => {
              session.current?.cancel();
              onError();
            }}
            onBarcodeScanned={frame => {
              if (!session.current || !enabled || AppState.currentState !== "active") return;
              const result = session.current.read(frame, performance.now());
              if (result === "accepted") onRead(frame.data);
              else if (result !== "ignored") setHint(result);
            }}
          />
          <Text style={ui.detail} accessibilityLiveRegion="polite">
            {hint === "aim" ? t("Show one barcode with space on both sides.", "দুই পাশে ফাঁকা জায়গাসহ একটি বারকোড দেখান।")
              : hint === "invalid" ? t("Invalid barcode. Try again or enter it manually.", "বারকোড সঠিক নয়। আবার স্ক্যান করুন অথবা হাতে লিখুন।")
              : hint === "changed" ? t("Different codes detected. Show just one label.", "একাধিক কোড পাওয়া গেছে। শুধু একটি লেবেল দেখান।")
              : t("Hold steady to confirm the code.", "কোড নিশ্চিত করতে স্থির রাখুন।")}
          </Text>
          <Button title={t("Cancel scan", "স্ক্যান বন্ধ")} onPress={cancel} />
        </View>
      </View>
    </Modal>
  );
}
