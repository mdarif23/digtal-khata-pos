import { Text } from "react-native";
import { assignmentReady } from "@ezpos/pos-core";
import { ui, Button } from "./ui";
import { useTrade, type TradeProps } from "./trade/useTrade";
import { TradeResult } from "./trade/TradeResult";
import { TenderEntry } from "./trade/TenderEntry";
import { ReversalEntry } from "./trade/ReversalEntry";

export { Code } from "./trade/PaymentCode";

export function Trade(props: TradeProps) {
  const { busy, basket, customerName, lineNames, back, reviewRequired = false } = props;
  const state = useTrade(props);
  const { t, labels, rights, form, error, receipt, pending, result, tracked, recover, filled, options,
    begin, reverse, ready, changed, tender, submit, reset } = state;
  const button = (title: string, onPress: () => void, quiet = false) => (
    <Button
      key={title}
      title={title}
      disabled={busy}
      onPress={onPress}
      quiet={quiet}
    />
  );
  return (
    <>
      <Text style={ui.title}>
        {form
          ? form.action === "tenders" ? t("Allocate payment", "পেমেন্ট ভাগ করুন") : labels[form.action]
          : t("Payments and returns", "পেমেন্ট ও ফেরত")}
      </Text>
      {error ? <Text style={ui.error}>{error}</Text> : null}
      {receipt ? <TradeResult receipt={receipt} pending={!!pending} labels={labels} t={t}/> : null}
      {!pending && !result && basket.delivery && <>
        <Text style={ui.detail}>{t("Delivery","ডেলিভারি")} · {basket.delivery.quotedFee.toFixed(2)} · {basket.delivery.name}</Text>
        <Text style={ui.detail}>{basket.delivery.phone} · {basket.delivery.address}</Text>
      </>}
      {!pending && !result && basket.charges?.map((c,i)=>(
        <Text key={i} style={ui.detail}>{c.label} · {c.amount.toFixed(2)}</Text>
      ))}
      {!pending && !result && tracked.map(i=>(
        <Text key={i.variantId} style={ui.detail}>
          {i.serialNumbers?.join(", ") ?? t("Batch","ব্যাচ")+" #"+i.batchId} × {i.quantity}
          {i.trackedPackSize && " × "+i.trackedPackSize+" "+t("pieces","পিস")}
          {i.priceOverride && " · "+t("Unit price","একক মূল্য")+" "+i.priceOverride.unitPrice.toFixed(2)+" · "+i.priceOverride.reason}
        </Text>
      ))}
      {pending ? (
        <>
          <Text selectable style={ui.label}>
            {pending.key}
          </Text>
          <Text style={ui.error}>
            {t(
              "Awaiting verification. Do not repeat payment or payout.",
              "যাচাই চলছে। আবার টাকা নেবেন বা দেবেন না।",
            )}
          </Text>
          {receipt?.status === "review" && (
            <Text style={ui.detail}>{t(
              "Ask a manager to review the original payment and transaction key before any further action.",
              "পরবর্তী পদক্ষেপের আগে ম্যানেজারকে মূল পেমেন্ট ও লেনদেনের কী যাচাই করতে বলুন।",
            )}</Text>
          )}
          {button(t("Check original transaction", "মূল লেনদেন যাচাই"), recover,
          )}
        </>
      ) : result ? null : !form ? (
        <>
          {filled ? (
            <Text style={ui.heading}>
              {t("Basket", "ঝুড়ি")} · {basket.total.toFixed(2)}
            </Text>
          ) : null}
          {reviewRequired && <Text style={ui.detail}>
            {t("Choose a payment method, then review prices and VAT.", "পেমেন্ট পদ্ধতি বেছে দাম ও ভ্যাট যাচাই করুন।")}
          </Text>}
          {options.map((a) =>
            rights?.[a]
              ? button(a === "tenders" && !rights.gift_card ? t("More payment options", "অন্যান্য পেমেন্ট মাধ্যম") : labels[a], () => begin(a))
              : null,
          )}
          {rights && !options.some((a) => rights[a]) ? (
            <Text style={ui.detail}>
              {t(
                "Unavailable for this account or API.",
                "এই অ্যাকাউন্টে সুবিধাটি নেই।",
              )}
            </Text>
          ) : null}
          {!filled && rights?.exchange ? (
            <Text style={ui.detail}>
              {t(
                "For an exchange, add replacements and request a quote.",
                "বদলের জন্য নতুন পণ্য যোগ করে দাম যাচাই করুন।",
              )}
            </Text>
          ) : null}
        </>
      ) : (
        <>
          {reverse ? (
            <ReversalEntry state={state} form={form} busy={busy}/>
          ) : (
            <TenderEntry state={state} form={form} busy={busy} basket={basket}
              customerName={customerName} lineNames={lineNames}/>
          )}
          {(reverse ? ready : assignmentReady(form.staff,basket.items.length,rights?.commission)) && !changed && (!tender || tender.ready)
            ? button(
                form.action === "tenders" ? t("Confirm payment","পেমেন্ট নিশ্চিত করুন") :
                  t("Confirm", "নিশ্চিত করুন") + " · " + labels[form.action],
                () => submit(form),
              )
            : null}
          {button(
            t("Back", "ফিরুন"),
            reset,
            true,
          )}
        </>
      )}
      {!pending
        ? button(t("Return to register", "রেজিস্টারে ফিরুন"), back, true)
        : null}
    </>
  );
}
