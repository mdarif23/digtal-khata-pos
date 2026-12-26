import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { currentTerminalId } from "@/auth/terminalBinding";
import { paperPaused, printSettingsEvent, setPaperPaused, usesReceiptPrinter } from "../public/printing";

function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener(printSettingsEvent, refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener(printSettingsEvent, refresh);
  };
}

const storageUnavailable = Number.NEGATIVE_INFINITY;

function snapshot() {
  if (window.ezposDesktop) return 0;
  const terminal = currentTerminalId();
  try {
    if (!terminal || !usesReceiptPrinter()) return 0;
    return paperPaused(terminal) ? -terminal : terminal;
  } catch {
    return storageUnavailable;
  }
}

export function useReceiptPaused() {
  return useSyncExternalStore(subscribe, snapshot, () => 0) < 0;
}

export function ReceiptPaperControl() {
  const { i18n } = useTranslation();
  const bn = i18n.language?.startsWith("bn");
  const state = useSyncExternalStore(subscribe, snapshot, () => 0);
  const [error, setError] = useState(false);
  if (!state) return null;
  if (state === storageUnavailable) {
    return <p role="alert" className="text-sm">{bn
      ? "প্রিন্টারের সেটিংস পড়া যাচ্ছে না। ব্রাউজারের স্টোরেজ দেখুন।"
      : "Receipt printing paused. Check browser storage to restore printer settings."}</p>;
  }
  const paused = state < 0;
  const guidance = paused
    ? (bn ? "রসিদ প্রিন্ট বন্ধ আছে। রোল, সতর্কবাতি ও উইন্ডোজ কিউ দেখুন। চালু করলে পুরোনো রসিদ আবার পাঠানো হবে না।"
          : "Receipts paused. Check the roll, warning light and Windows queue. Resuming won’t resend past receipts.")
    : (bn ? "উইন্ডোজ সব সময় কাগজ শেষ হওয়ার খবর দেয় না। সতর্কবাতি দেখুন।"
          : "Check the paper light. Windows may miss an empty roll.");
  return (
    <div className={`w-full rounded-md border px-3 py-2 text-start text-sm ${paused ? "border-amber-500 bg-amber-500/10" : "border-border"}`}>
      <p role={paused ? "alert" : "status"}>{guidance}</p>
      <button type="button" className="mt-1 min-h-8 font-medium underline underline-offset-4"
        onClick={() => {
          try {
            setPaperPaused(Math.abs(state), !paused);
            setError(false);
          } catch { setError(true); }
        }}>
        {paused ? (bn ? "কাগজ দেখেছি, প্রিন্ট চালু করুন" : "Paper checked · Resume receipts")
          : (bn ? "রসিদ প্রিন্ট বন্ধ রাখুন" : "Pause receipt printing")}
      </button>
      {error && <p role="alert">{bn ? "পরিবর্তনটি সংরক্ষণ করা যায়নি।" : "Setting not saved. Check the terminal and browser storage."}</p>}
    </div>
  );
}
