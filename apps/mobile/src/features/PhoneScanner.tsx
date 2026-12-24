import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import type { phoneCounter } from "../platform/counter";
import { ui, Button, Field } from "./ui";

export function PhoneScanner({
  state,
  api,
  bn,
  busy,
  enabled,
  run,
  permissionDialog,
  back,
}: {
  state: ReturnType<ReturnType<typeof phoneCounter>["read"]>;
  api: ReturnType<typeof phoneCounter>;
  bn: boolean;
  busy: boolean;
  enabled: boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  permissionDialog: (open: boolean) => void;
  back: () => void;
}) {
  const [permission, ask] = useCameraPermissions();
  const [camera, setCamera] = useState(false);
  const [barcode, setBarcode] = useState("");
  const active = useRef(false);
  const t = (en: string, b: string) => (bn ? b : en);
  const { link, pending, held, last } = state;
  const stop = () => {
    active.current = false;
    setCamera(false);
  };
  const scan = () =>
    run(async () => {
      if (!permission?.granted) {
        permissionDialog(true);
        try {
          if (!(await ask()).granted)
            throw Error(
              t(
                "Allow camera access to pair or scan.",
                "ক্যামেরা ব্যবহারের অনুমতি দিন।",
              ),
            );
        } finally {
          permissionDialog(false);
        }
      }
      active.current = true;
      setCamera(true);
    });
  const send = (code: string) =>
    run(async () => {
      setBarcode("");
      if (link) await api.scan(code);
      else await api.pair(code);
    });
  return (
    <>
      <Text style={ui.title}>
        {link
          ? t("Counter", "কাউন্টার") + " #" + link.terminal
          : t("Phone baskets", "ফোনের ঝুড়ি")}
      </Text>
      <Text style={ui.detail}>
        {t(
          "Only the Windows cashier takes payment. Do not collect cash on this phone.",
          "শুধু উইন্ডোজ কাউন্টারে পেমেন্ট নিন। এই ফোনে টাকা নেবেন না।",
        )}
      </Text>
      {held ? (
        <View style={ui.card}>
          <Text style={ui.heading}>
            {t("Basket sent", "ঝুড়ি পাঠানো হয়েছে")} · {held.slice(0, 8)}
          </Text>
          <Text style={ui.detail}>
            {t(
              "Ask the cashier to claim this basket and check the new total.",
              "কাউন্টারে ঝুড়ি নিয়ে নতুন মোট যাচাই করুন।",
            )}
          </Text>
        </View>
      ) : null}
      {pending ? (
        <View style={ui.card}>
          <Text style={ui.heading}>
            {t("Waiting for confirmation", "নিশ্চিতকরণ বাকি")}
          </Text>
          <Text selectable style={ui.detail}>
            {pending.action === "hold" ? pending.id : pending.barcode}
          </Text>
          <Button
            disabled={busy}
            onPress={() => run(api.retry)}
            title={t("Retry same request", "একই অনুরোধ আবার পাঠান")}
          />
        </View>
      ) : camera ? (
        <>
          <CameraView
            style={{ height: 260 }}
            barcodeScannerSettings={{
              barcodeTypes: link
                ? [
                    "ean13",
                    "ean8",
                    "upc_a",
                    "upc_e",
                    "code128",
                    "code39",
                    "itf14",
                  ]
                : ["qr"],
            }}
            onMountError={() => {
              stop();
              void run(async () => {
                throw Error("Check camera access.");
              });
            }}
            onBarcodeScanned={({ data }) => {
              if (!active.current || busy) return;
              stop();
              void send(data);
            }}
          />
          <Button
            disabled={busy}
            title={t("Cancel scan", "স্ক্যান বন্ধ")}
            onPress={stop}
          />
        </>
      ) : (
        <>
          {last ? (
            <Text style={ui.heading}>
              {t("Added", "যোগ হয়েছে")} · {last}
            </Text>
          ) : null}
          {enabled ? (
            <View style={ui.card}>
              {!link ? (
                <Text style={ui.detail}>
                  {t(
                    "On Windows open Phone baskets, then Pair phone scanner.",
                    "উইন্ডোজে Phone baskets থেকে Pair phone scanner চাপুন।",
                  )}
                </Text>
              ) : null}
              <Button
                disabled={busy}
                onPress={scan}
                title={
                  link
                    ? t("Scan next product", "পরের পণ্য স্ক্যান করুন")
                    : t("Scan counter QR", "কাউন্টারের QR স্ক্যান করুন")
                }
              />
              {link ? (
                <>
                  <Field
                    label={t("Barcode", "বারকোড")}
                    value={barcode}
                    maxLength={120}
                    onChangeText={setBarcode}
                  />
                  <Button
                    disabled={busy || !barcode.trim()}
                    onPress={() => send(barcode)}
                    title={t("Send barcode", "বারকোড পাঠান")}
                  />
                </>
              ) : null}
            </View>
          ) : null}
          {link ? (
            <Button
              disabled={busy}
              quiet
              onPress={() => run(api.disconnect)}
              title={t("Disconnect scanner", "স্ক্যানার বিচ্ছিন্ন করুন")}
            />
          ) : null}
        </>
      )}
      {!camera ? (
        <Button
          disabled={busy}
          quiet
          onPress={back}
          title={t("Register", "রেজিস্টার")}
        />
      ) : null}
    </>
  );
}
