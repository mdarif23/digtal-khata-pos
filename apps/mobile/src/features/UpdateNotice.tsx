import { useEffect, useState } from "react";
import { AppState, Linking, Text, View } from "react-native";
import { labCatalog, updateDecision } from "@ezpos/pos-core";
import { expo } from "../../app.json";
import { Button, ui } from "./ui";
import { customerConfig } from "../platform/customer";

const customer = customerConfig(expo);
const android: { package: string; versionCode?: number } = expo.android;
const offer = labCatalog.find(item => item.platform === "android-arm64" &&
  item.id === android.package && item.current === android.versionCode);
// App.tsx unmounts the register when Android backgrounds the activity.
// Keep the reminder for this process without writing to the sales database.
let snoozedUntil = 0;

export function UpdateNotice(props: { bn: boolean; idle: boolean; clear: () => boolean }) {
  if (customer) {
    if (customer.rehearsal || !props.idle || !props.clear()) return null;
    return <CustomerUpdate {...props} url={customer.site + "/download"} />;
  }
  return offer && expo.version === "0.10.0" ? <Banner {...props} /> : null;
}

// Only open the distributor's HTTPS page. The Android package installer
// enforces the existing signer. The app never fetches or executes APK files.
function CustomerUpdate({ bn, url, clear }: { bn: boolean; url: string; clear: () => boolean }) {
  const [failed, setFailed] = useState(false);
  return <View>
    <Button quiet title={(bn ? "আপডেট দেখুন" : "Check for updates") + " · " + expo.version}
      onPress={() => {
        if (AppState.currentState !== "active" || !clear()) return;
        void Linking.openURL(url).catch(() => setFailed(true));
      }} />
    {failed && <Text style={ui.detail}>{bn ? "ব্রাউজারে খুলুন " : "Open in your browser "} {url}</Text>}
  </View>;
}

function Banner({ bn, idle, clear }: { bn: boolean; idle: boolean; clear: () => boolean }) {
  const [hiddenUntil, hide] = useState(snoozedUntil);
  const [active, setActive] = useState(AppState.currentState === "active");
  const [, refresh] = useState(0);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", state => setActive(state === "active"));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => refresh(n => n + 1), 15000);
    return () => clearInterval(timer);
  }, [active]);
  if (!offer || !active || Date.now() < hiddenUntil) return null;
  const status = updateDecision(offer, {
    platform: "android-arm64", id: android.package, build: Number(android.versionCode), idle,
  }, clear);
  if (!status) return null;
  const label = status === "review"
    ? (bn ? "পর্যালোচনার জন্য প্রস্তুত" : "Ready for review")
    : (bn ? "পরে দেখুন। শিফট শেষ করে সব বিক্রি সিঙ্ক করুন।" : "Deferred. Close the shift and sync all sales.");
  return <View style={ui.card}>
    <Text style={ui.label} accessibilityLiveRegion="polite">
      {bn ? "ল্যাব আপডেট" : "Lab update"} · {offer.current} → {offer.target} · {label}
    </Text>
    <Text style={ui.detail}>{bn ? "ইনস্টল বন্ধ আছে।" : "Installation is disabled."}</Text>
    <Button quiet title={bn ? "এক ঘণ্টা পরে মনে করান" : "Remind me in one hour"}
      onPress={() => {
        snoozedUntil = Date.now() + 3600000;
        hide(snoozedUntil);
      }} />
  </View>;
}
