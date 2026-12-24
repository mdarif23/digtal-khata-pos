import { useEffect, useState } from "react";
import { Alert, Text, View } from "react-native";
import { priceLines, type Slot, type Ticket } from "../platform/allowances";
import { Button, ui } from "./ui";
import { amount } from "../platform/cash";
import { Pad } from "./Pad";

const money = (n: number) => (n / 100).toFixed(2);
export function Allowances({
  slots,
  bn,
  busy,
  available,
  onReturn,
  onSell,
  onSync,
  back,
}: {
  slots: Slot[];
  bn: boolean;
  available: (ticket: Ticket) => boolean;
  busy: boolean;
  onReturn: (key: string) => void;
  onSell: (key: string, cash: number) => Promise<void>;
  onSync: () => void;
  back: () => void;
}) {
  const [key, pick] = useState("");
  const [cash, setCash] = useState("");
  const t = (en: string, b: string) => (bn ? b : en);
  const selected = slots.find((s) => s.key === key && s.state === "ready");
  const waiting = slots.filter(
    (s) => s.state !== "confirmed" && s.state !== "ready",
  );
  const ready = slots.filter((s) => s.state === "ready");
  const [, tick] = useState(0);
  useEffect(() => {
    if (!ready.length) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [ready.length]);
  const locked = t(
    "Expired or unverified. Reconnect before taking cash.",
    "মেয়াদ শেষ বা যাচাই হয়নি। নগদ নেওয়ার আগে সংযোগ করুন।",
  );
  const charged = slots
    .filter((s) => s.payment && s.state !== "confirmed")
    .reduce((sum, s) => sum + s.ticket!.poisha, 0);
  const states = {
    request: t("Reservation not verified", "বরাদ্দ যাচাই হয়নি"),
    ready: t("Reserved · unused", "বরাদ্দ · অব্যবহৃত"),
    pending: t("Cash saved · upload pending", "নগদ সংরক্ষিত · আপলোড বাকি"),
    ack: t(
      "Invoice saved · acknowledgement pending",
      "রসিদ সংরক্ষিত · যাচাই বাকি",
    ),
    returning: t("Return pending", "ফেরত বাকি"),
    released: t("Returned", "ফেরত"),
    confirmed: t("Confirmed", "নিশ্চিত"),
  };
  const lines = (slot: Slot) => slot.ticket?.pricingVersion === 2 ? (
    <View>
      {priceLines(slot.ticket).map(l => <Text key={l.variantId} style={ui.detail}>
        {l.name} · {l.quantity} × {l.price.toFixed(2)}
      </Text>)}
      {slot.ticket.offers?.map((o,i) => <Text key={i} style={ui.label}>
        {o.name} · −{money(o.amount)}
      </Text>)}
      <Text style={ui.detail}>
        {t("Reserved subtotal","বরাদ্দ মূল্য")} {money(slot.ticket.subtotal!)} · {t("Saved","সাশ্রয়")} {money(slot.ticket.savings!)}
        {" · VAT "}{slot.ticket.vat.toFixed(2)}
      </Text>
    </View>
  ) : slot.ticket?.items.map((i, n) => (
      <Text key={i.variantId} style={ui.detail}>
        {slot.ticket!.names[n]} × {i.quantity}
      </Text>
    ));
  if (selected?.ticket) {
    const unlocked = available(selected.ticket);
    const total = selected.ticket.poisha;
    const given = Math.round(Number(cash) * 100);
    return (
      <>
        <Text style={ui.heading}>
          {t("Offline cash sale", "অফলাইন নগদ বিক্রয়")}
        </Text>
        <View style={ui.card}>
          {lines(selected)}
          <Text style={ui.title}>BDT {money(total)}</Text>
          <Text style={ui.detail}>
            {t("Walk-in · cash only", "সাধারণ ক্রেতা · শুধু নগদ")}
          </Text>
        </View>
        <Button
          quiet
          title={t("Exact cash", "সমপরিমাণ")}
          onPress={() => setCash(money(total))}
        />
        <Pad value={cash} setValue={setCash} />
        <Text style={ui.label}>
          {given >= total ? t("Change", "ফেরত") : t("Remaining", "বাকি")} ·{" "}
          {money(Math.abs(given - total))}
        </Text>
        {!unlocked ? <Text style={ui.error}>{locked}</Text> : null}
        <Button
          title={t("Save offline payment", "অফলাইন পেমেন্ট সংরক্ষণ")}
          disabled={busy || !unlocked || given < total}
          onPress={async () => {
            await onSell(key, Math.round(amount(cash) * 100));
            pick("");
            setCash("");
          }}
        />
        <Button
          quiet
          title={t("Cancel", "বাতিল")}
          disabled={busy}
          onPress={() => {
            pick("");
            setCash("");
          }}
        />
      </>
    );
  }
  return (
    <>
      <Text style={ui.title}>{t("Offline baskets", "অফলাইন ঝুড়ি")}</Text>
      <Text style={ui.detail}>
        {t("Unused", "অব্যবহৃত")} {ready.length} · {t("Pending", "বাকি")}{" "}
        {waiting.length} · BDT {money(charged)}
      </Text>
      <Text style={ui.detail}>
        {t(
          "A saved payment already includes the cash. Never charge it again.",
          "সংরক্ষিত পেমেন্টের টাকা আবার নেবেন না।",
        )}
      </Text>
      <View style={ui.wrap}>
        <Button
          disabled={busy}
          title={t("Sync now", "সিঙ্ক করুন")}
          onPress={onSync}
        />
        <Button
          disabled={busy}
          quiet
          title={t("Register", "রেজিস্টার")}
          onPress={back}
        />
      </View>
      {!slots.length ? (
        <Text style={ui.detail}>
          {t(
            "Choose base units in a walk-in basket while connected, then reserve it here.",
            "সংযুক্ত অবস্থায় মূল একক দিয়ে ঝুড়ি বরাদ্দ করুন।",
          )}
        </Text>
      ) : null}
      {[...slots].reverse().map((slot) => (
        <View key={slot.key} style={ui.card}>
          <Text style={ui.heading}>{states[slot.state]}</Text>
          {slot.receipt ? (
            <Text selectable style={ui.label}>
              {slot.receipt.invoice}
            </Text>
          ) : null}
          <Text selectable style={ui.detail}>
            {slot.key}
          </Text>
          {lines(slot)}
          {slot.ticket ? (
            <Text style={ui.heading}>BDT {money(slot.ticket.poisha)}</Text>
          ) : null}
          {slot.state === "ready" && slot.ticket ? (
            <>
              <Text style={ui.detail}>
                {t("Expires", "মেয়াদ")} ·{" "}
                {new Date(slot.ticket.expires).toLocaleString()}
              </Text>
              {available(slot.ticket) ? (
                <Button
                  title={t("Take cash", "নগদ নিন")}
                  disabled={busy}
                  onPress={() => {
                    if (available(slot.ticket!)) pick(slot.key);
                  }}
                />
              ) : (
                <Text style={ui.error}>{locked}</Text>
              )}
              <Button
                quiet
                title={t("Return unused basket", "অব্যবহৃত ঝুড়ি ফেরত")}
                disabled={busy}
                onPress={() =>
                  Alert.alert(
                    t("Return unused stock?", "পণ্য ফেরত দেবেন?"),
                    t(
                      "This basket cannot be sold after return.",
                      "ফেরতের পরে এই ঝুড়ি বিক্রি করা যাবে না।",
                    ),
                    [
                      { text: t("Cancel", "বাতিল") },
                      {
                        text: t("Return", "ফেরত"),
                        onPress: () => onReturn(slot.key),
                      },
                    ],
                  )
                }
              />
            </>
          ) : null}
          {slot.payment && slot.ticket ? (
            <Text style={ui.detail}>
              {new Date(slot.payment.at).toLocaleString()}
              {"\n"}
              {t("Cash", "নগদ")} {money(slot.payment.cash)} ·{" "}
              {t("Change", "ফেরত")}{" "}
              {money(slot.payment.cash - slot.ticket.poisha)}
            </Text>
          ) : null}
        </View>
      ))}
    </>
  );
}
