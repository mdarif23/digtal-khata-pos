import { useEffect, useReducer, useState, useRef } from "react";
import { View, Text } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import {
  StockPanel,
  stockActions,
  stockSections,
  stockSummary,
  type StockClient,
} from "@ezpos/pos-core";
import { ui, Button, Field } from "./ui";

const labels: Record<string, string> = {
  "On hand": "মজুত",
  "Purchase orders": "ক্রয় আদেশ",
  "Supplier dues": "সরবরাহকারীর বাকি",
  "Count approvals": "গণনা অনুমোদন",
  Transfers: "স্থানান্তর",
  "Receive purchase": "ক্রয় গ্রহণ",
  "Return to supplier": "সরবরাহকারীকে ফেরত",
  "Submit count": "গণনা জমা দিন",
  "Approve count": "গণনা অনুমোদন করুন",
  "Adjust stock": "মজুত সমন্বয়",
  "Draft transfer": "স্থানান্তরের খসড়া",
  "Reserve stock": "মজুত সংরক্ষণ",
  "Ship reserved units": "সংরক্ষিত পণ্য পাঠান",
  "Receive transfer": "স্থানান্তর গ্রহণ",
  "New on-hand quantity": "নতুন মজুত",
  "Counted units": "গণনা করা পরিমাণ",
  Reason: "কারণ",
  "Reason category": "কারণের ধরন",
  Destination: "গন্তব্য",
  "Batch number": "ব্যাচ নম্বর",
  "Expiry (YYYY-MM-DD)": "মেয়াদ (YYYY-MM-DD)",
  "Serials separated by commas": "কমা দিয়ে সিরিয়াল লিখুন",
  Lost: "হারানো",
  Damaged: "নষ্ট",
  Found: "পাওয়া গেছে",
  "Count correction": "গণনা সংশোধন",
  "Quantity in base units": "মূল এককে পরিমাণ",
};
export function Stock({
  api,
  back,
  permissionDialog,
  bn,
}: {
  api: StockClient;
  back: () => void;
  permissionDialog: (active: boolean) => void;
  bn: boolean;
}) {
  const [, update] = useReducer((n) => n + 1, 0);
  const [m] = useState(() => new StockPanel(api, update));
  const [permission, ask] = useCameraPermissions();
  const camera = useRef(false);
  const [scan, show] = useState(false);
  const { busy, error, section, options, draft, history, review, rows } = m;
  const t = (s: string, b?: string) => (bn ? (b ?? labels[s] ?? s) : s);
  useEffect(() => {
    void m.open();
    return () => {
      camera.current = false;
    };
  }, [m]);
  function stop() {
    camera.current = false;
    show(false);
  }
  function start() {
    void m.run(async () => {
      if (!permission?.granted) {
        permissionDialog(true);
        try {
          if (!(await ask()).granted)
            throw Error(t("Type the barcode instead.", "বারকোড লিখুন।"));
        } finally {
          permissionDialog(false);
        }
      }
      camera.current = true;
      show(true);
    });
  }
  const button = (
    title: string,
    fn: () => void,
    quiet = false,
    key = title,
  ) => (
    <Button
      key={key}
      disabled={busy}
      title={title}
      onPress={fn}
      quiet={quiet}
    />
  );
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.heading}>{t("Stock and purchases", "মজুত ও ক্রয়")}</Text>
      {error ? <Text style={ui.error}>{error}</Text> : null}
      {history.pending ? (
        button(
          t("Check previous stock action", "আগের কাজ যাচাই করুন"),
          () => void m.recover(),
        )
      ) : (
        <>
          {history.last && !draft ? (
            <Text style={ui.detail}>
              {t("Last result", "শেষ ফলাফল")} · {stockSummary(history.last)}
            </Text>
          ) : null}
          {draft ? (
            <View style={ui.card}>
              <Text style={ui.heading}>{t(stockActions[draft.action])}</Text>
              <Text style={ui.label}>{draft.row.name}</Text>
              <Text style={ui.detail}>{draft.row.detail}</Text>
              {m.fields.map(({ key, label, choices }) =>
                review ? (
                  <Text style={ui.label} key={key}>
                    {t(label)} ·{" "}
                    {t(
                      choices?.find(([id]) => id === draft.values[key])?.[1] ??
                        draft.values[key] ??
                        "",
                    )}
                  </Text>
                ) : choices ? (
                  <View key={key} style={{ gap: 8 }}>
                    <Text style={ui.label}>{t(label)}</Text>
                    <View style={ui.wrap}>
                      {choices.map(([id, name]) =>
                        button(
                          t(name),
                          () => m.change(key, id),
                          draft.values[key] !== id,
                          id,
                        ),
                      )}
                    </View>
                  </View>
                ) : (
                  <Field
                    key={key}
                    label={t(label)}
                    value={draft.values[key] ?? ""}
                    editable={!busy}
                    autoCapitalize="none"
                    keyboardType={key === "quantity" ? "number-pad" : "default"}
                    onChangeText={(v) => m.change(key, v)}
                  />
                ),
              )}
              {button(
                review
                  ? t("Confirm", "নিশ্চিত করুন") +
                      " · " +
                      t(stockActions[draft.action])
                  : t("Review draft", "খসড়া দেখুন"),
                () => void m.confirm(),
              )}
              {button(
                review ? t("Edit", "সম্পাদনা") : t("Back", "ফিরুন"),
                () => m.edit(review ? draft : undefined),
                true,
              )}
            </View>
          ) : (
            <>
              <View style={ui.wrap}>
                {options.sections.map((s) =>
                  button(
                    t(stockSections[s]),
                    () => {
                      stop();
                      m.choose(s);
                    },
                    s !== section,
                  ),
                )}
              </View>
              {section ? (
                <>
                  <Field
                    label={t(
                      "Product, barcode or reference",
                      "পণ্য, বারকোড বা রেফারেন্স",
                    )}
                    value={m.query}
                    editable={!busy}
                    maxLength={100}
                    onChangeText={(q) => m.search(q)}
                  />
                  {scan ? (
                    <>
                      <CameraView
                        style={{ height: 220 }}
                        onMountError={stop}
                        onBarcodeScanned={({ data }) => {
                          if (camera.current) {
                            stop();
                            m.search(data.trim());
                          }
                        }}
                      />
                      {button(
                        t("Stop scanning", "স্ক্যান বন্ধ করুন"),
                        stop,
                        true,
                      )}
                    </>
                  ) : (
                    <View style={ui.wrap}>
                      {button(t("Find", "খুঁজুন"), () => void m.find())}
                      {section !== "balances" &&
                        button(
                          t("Scan barcode", "বারকোড স্ক্যান"),
                          start,
                          true,
                        )}
                    </View>
                  )}
                  {rows?.length === 0 ? (
                    <Text style={ui.detail}>
                      {t("No matches", "কিছু পাওয়া যায়নি")}
                    </Text>
                  ) : null}
                  {rows?.slice(0, 25).map((row) => (
                    <View key={row.id} style={ui.card}>
                      <Text style={ui.label}>{row.name}</Text>
                      <Text style={ui.detail}>{row.detail}</Text>
                      <View style={ui.wrap}>
                        {row.actions.map((action) =>
                          button(
                            t(stockActions[action]),
                            () => {
                              stop();
                              m.edit({ row, action, values: {} });
                            },
                            true,
                          ),
                        )}
                      </View>
                    </View>
                  ))}
                  {rows && rows.length > 25
                    ? button(
                        t("Next 25", "পরবর্তী ২৫"),
                        () => void m.find(rows[24]!.id),
                      )
                    : null}
                </>
              ) : !busy && !options.sections.length ? (
                <Text style={ui.detail}>
                  {t("No stock actions available.", "মজুতের কাজ উপলভ্য নেই।")}
                </Text>
              ) : null}
            </>
          )}
        </>
      )}
      {button(
        t("Back to register", "রেজিস্টারে ফিরুন"),
        () => {
          stop();
          back();
        },
        true,
      )}
    </View>
  );
}
