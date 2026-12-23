import { useEffect, useMemo, useState } from "react";
import { View, Text } from "react-native";
import qr from "qrcode-generator";
import {
  assignmentReady,
  reversalLines,
  pricingCommand, type PricingPreview,
  editTender, reviewedTender, startTender, tenderState, needsPricingReview, hasTenderChoice,
  selectReversalLine,
  basketTradeActions,
  trackedReplacements,
  previewCommand,
  tradeCommand,
  redemptionPoints,
  usedBasket,
  type Basket,
  type ExchangePreview,
  type TradeForm,
  type Original,
  type TradeReceipt,
  type TradeRights,
} from "@ezpos/pos-core";
import { ui, Field, Button } from "./ui";
import { canApprove, exchangeContext, newTradeForm, quotedExchange, reviseSelection } from "../platform/reversal";
import { SalesCredit } from "./SalesCredit";
import { TenderOptions } from "./TenderOptions";
import { ReversalOptions, reviewNotice } from "./ReversalOptions";
import type { trades } from "../platform/trade";

export function Code({ value }: { value: string }) {
  return useMemo(() => {
    const q = qr(0, "M");
    q.addData(value);
    q.make();
    const n = q.getModuleCount(),
      size = Math.max(1, Math.floor(268 / (n + 8)));
    const runs = [];
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        if (!q.isDark(y, x)) continue;
        const start = x;
        while (x + 1 < n && q.isDark(y, x + 1)) x++;
        runs.push(
          <View
            key={y * n + start}
            style={{
              position: "absolute",
              top: (y + 4) * size,
              left: (start + 4) * size,
              width: (x - start + 1) * size,
              height: size,
              backgroundColor: "black",
            }}
          />,
        );
      }
    return (
      <View
        accessibilityLabel="Payment QR"
        style={{
          alignSelf: "center",
          backgroundColor: "white",
          width: (n + 8) * size,
          height: (n + 8) * size,
        }}
      >
        {runs}
      </View>
    );
  }, [value]);
}
type Props = {
  api: ReturnType<typeof trades>;
  bn: boolean;
  basket: Basket;
  lineNames?: string[];
  customerName?: string | undefined;
  reviewRequired?: boolean;
  busy: boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  done: () => void;
  back: () => void;
};
export function Trade({ api, bn, basket, lineNames, customerName, reviewRequired = false, busy, run, done, back }: Props) {
  const t = (a: string, b: string) => (bn ? b : a);
  const labels = {
    tenders: t("Gift card, split and reviewed cash", "গিফট কার্ড, ভাগ করে পেমেন্ট ও যাচাইকৃত নগদ"),
    due: t("Customer due", "গ্রাহকের বাকি"),
    store_credit: t("Pay with store credit", "স্টোর ক্রেডিট দিয়ে পরিশোধ"),
    loyalty_points: t("Redeem loyalty points", "লয়্যালটি পয়েন্ট ব্যবহার"),
    card: t("Verified card", "কার্ড যাচাই"),
    bangla_qr: t("Bangla QR", "বাংলা কিউআর"),
    return: t("Return", "ফেরত"),
    exchange: t("Exchange", "বদল"),
    void: t("Void sale", "বিক্রয় বাতিল"),
    cancelled: t("Not posted", "রেকর্ড হয়নি"),
  };
  const [rights, setRights] = useState<TradeRights>(),
    [form, set] = useState<TradeForm>(),
    [invoice, search] = useState(""),
    [original, select] = useState<Original>(),
    [reviewed, setPreview] = useState<{context: string; quote: ExchangePreview}>(),
    [pricing, setPricing] = useState<PricingPreview>(),
    [tenderContext, setContext] = useState<string>(),
    [result, show] = useState<TradeReceipt>(),
    [error, fail] = useState("");
  const { pending, last } = api.read();
  const filled = !!basket.items.length;
  useEffect(() => {
    if (!api.read().pending)
      void api
        .rights()
        .then(setRights)
        .catch(() =>
          fail(t("Reconnect to review a sale.", "বিক্রয় দেখতে সংযোগ দিন।")),
        );
  }, [api]);
  const button = (title: string, onPress: () => void, quiet = false) => (
    <Button
      key={title}
      title={title}
      disabled={busy}
      onPress={onPress}
      quiet={quiet}
    />
  );
  const act = (fn: () => Promise<void>) =>
    run(async () => {
      fail("");
      try {
        await fn();
      } catch (e) {
        fail(e instanceof Error ? e.message : "Check connection.");
      }
    });
  const present = (receipt: TradeReceipt) => {
    show(receipt);
    set(undefined);
    if (usedBasket(receipt)) done();
  };
  const tender = rights && form && (form.action === "tenders" || form.action === "due")
    ? tenderState(form, basket, rights, pricing) : undefined;
  const changed = !!tender && tenderContext !== JSON.stringify(basket);
  useEffect(() => {
    if (changed) {
      set(undefined);
      setPricing(undefined);
      fail(t("The basket changed. Review the items again.", "ঝুড়ি পরিবর্তিত হয়েছে। আবার যাচাই করুন।"));
    }
  }, [changed]);
  const patch = (v: Partial<TradeForm>) => {
    if (!form || busy) return;
    if (!tender) return set({...form, ...v});
    const next = editTender(form, v);
    if (!next.pricingReview) setPricing(undefined);
    set(next);
  };
  const checkPrices = () => act(async () => {
    if (!form || !tender?.canReview || changed) return;
    const draft = editTender(form, {vatPercent: form.vatPercent ?? ""});
    setPricing(undefined);
    set(draft);
    const quote = await api.pricing(pricingCommand(draft, basket));
    setPricing(quote);
    set(reviewedTender(draft, quote));
  });
  const enhanced = !!rights?.reversalOptions;
  const stale = !!reviewed && (!original || reviewed.context !== exchangeContext(basket, original));
  const preview = stale ? undefined : reviewed?.quote;
  useEffect(() => {
    if (stale) {
      setPreview(undefined);
      set(current => current?.action === "exchange" ? reviseSelection(current, {}) : current);
    }
  }, [stale]);
  const chooseInvoice = (action: TradeForm["action"], sale?: Original) => {
    setPreview(undefined);
    select(sale);
    setPricing(undefined);
    setContext(JSON.stringify(basket));
    set(startTender(newTradeForm(action, enhanced ? sale : undefined), basket, reviewRequired));
  };
  const revise = (change: Partial<TradeForm>) => {
    setPreview(undefined);
    if (form) set(reviseSelection(form, change));
  };
  const checkExchange = () => act(async () => {
    if (!original || form?.action !== "exchange" || !enhanced) return;
    revise({});
    const quote = await api.preview(previewCommand(form, basket, original), basket.total);
    setPreview({context: exchangeContext(basket, original), quote});
    set(quotedExchange(form, original, quote));
  });
  const {available,selected,restock,rows,next,editQuantity,toggle,serialChoices} = reversalLines(original,form);
  const reverse = form && ["return", "exchange", "void"].includes(form.action);
  const review = enhanced && original && form && reviewNotice(original, form.action, t);
  const ready = !!original && !!form && (!enhanced || canApprove(form, original, preview));
  const r = result ?? (!pending && !form ? last : undefined);
  const tracked = basket ? trackedReplacements(basket) : [];
  const options = filled
    ? basketTradeActions(basket, rights)
      .filter(a => a !== "tenders" || hasTenderChoice(basket, rights))
      .filter(a => !(reviewRequired || needsPricingReview(basket)) ||
        (rights?.pricingReview && (a === "due" || a === "tenders")))
    : (["return", "void"] as const);
  const cash = Number(form?.amount || 0);
  return (
    <>
      <Text style={ui.title}>
        {form
          ? form.action === "tenders" ? t("Allocate payment", "পেমেন্ট ভাগ করুন") : labels[form.action]
          : t("Payments and returns", "পেমেন্ট ও ফেরত")}
      </Text>
      {error ? <Text style={ui.error}>{error}</Text> : null}
      {r ? (
        <View style={ui.card}>
          <Text style={ui.heading}>
            {r.action === "tenders" ? t("Payment", "পেমেন্ট") : labels[r.action]} · {r.status}
          </Text>
          {r.invoice ? (
            <Text selectable style={ui.heading}>
              {r.invoice}
              {r.replacement ? " → " + r.replacement : ""}
            </Text>
          ) : null}
          {r.total != null ? (
            <Text style={ui.detail}>
              {t("Total", "মোট")} {r.total.toFixed(2)} · {t("Cash", "নগদ")}{" "}
              {r.cash?.toFixed(2)} ·{" "}
              {r.redeemed != null
                ? t("Redeemed", "ব্যবহৃত") + " " + r.redeemed.toFixed(2) +
                  (r.points != null ? " · " + r.points + t(" points"," পয়েন্ট") : "")
                : r.due != null
                ? t("Due", "বাকি") + " " + r.due.toFixed(2)
                : t("Provider", "প্রদানকারী") +
                  " " +
                  r.providerAmount?.toFixed(2)}
            </Text>
          ) : null}
          {r.tenders?.filter(row => row.method !== "due").map(row => <Text style={ui.detail} key={row.method}>
            {row.method === "gift_card" ? t("Gift card","গিফট কার্ড") :
              row.method === "store_credit" ? t("Store credit","স্টোর ক্রেডিট") : t("Loyalty","লয়্যালটি")} · {row.amount.toFixed(2)}
          </Text>)}
          {r.cashOut != null ? (
            <Text style={ui.detail}>
              {t("Cash out", "নগদ প্রদান")} {r.cashOut.toFixed(2)} ·{" "}
              {t("Due reduced", "বাকি কমেছে")}{" "}
              {(r.receivableReduction ?? 0).toFixed(2)} ·{" "}
              {t("Electronic", "ইলেকট্রনিক")} {(r.electronic ?? 0).toFixed(2)}
            </Text>
          ) : null}
          {r.difference != null ? (
            <Text style={ui.detail}>
              {t("Difference", "পার্থক্য")} {r.difference.toFixed(2)}
            </Text>
          ) : null}
          {!!r.storeCredit && <Text style={ui.detail}>{t("Store credit issued", "প্রদত্ত স্টোর ক্রেডিট")} · {r.storeCredit.toFixed(2)}</Text>}
          {!!r.cashIn && <Text style={ui.detail}>{t("Cash received", "নগদ গ্রহণ")} · {r.cashIn.toFixed(2)}</Text>}
          {!!r.externalIn && <Text style={ui.detail}>
            {r.collectionMethod === "card" ? t("External card", "বাহ্যিক কার্ড") : t("External Bangla QR", "বাহ্যিক বাংলা কিউআর")} · {r.externalIn.toFixed(2)}
          </Text>}
          {r.code && pending ? (
            <>
              <Text style={ui.label}>
                {r.action === "card"
                  ? t(
                      "Customer scans to open secure card checkout",
                      "গ্রাহক স্ক্যান করে কার্ডে পরিশোধ করবেন",
                    )
                  : t(
                      "Scan with a Bangla QR app",
                      "বাংলা কিউআর অ্যাপে স্ক্যান করুন",
                    )}
              </Text>
              <Code value={r.code} />
            </>
          ) : null}
          <Text selectable style={ui.detail}>
            {r.transactionId} {r.key}
          </Text>
        </View>
      ) : null}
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
          {r?.status === "review" && (
            <Text style={ui.detail}>{t(
              "Ask a manager to review the original payment and transaction key before any further action.",
              "পরবর্তী পদক্ষেপের আগে ম্যানেজারকে মূল পেমেন্ট ও লেনদেনের কী যাচাই করতে বলুন।",
            )}</Text>
          )}
          {button(t("Check original transaction", "মূল লেনদেন যাচাই"), () =>
            act(async () => present(await api.recover())),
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
              ? button(a === "tenders" && !rights.gift_card ? t("More payment options", "অন্যান্য পেমেন্ট মাধ্যম") : labels[a], () => {
                  search("");
                  chooseInvoice(a);
                  fail("");
                })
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
            <>
              <Field
                label={t("Original invoice", "মূল চালান")}
                value={invoice}
                editable={!busy}
                maxLength={50}
                onChangeText={(v) => {
                  search(v);
                  chooseInvoice(form.action);
                }}
              />
              {button(
                t("Find sale", "বিক্রয় খুঁজুন"),
                () => act(async () => {
                  chooseInvoice(form.action);
                  const sale = await api.lookup(invoice.trim());
                  chooseInvoice(form.action, sale);
                }),
                true,
              )}
              {original ? (
                <>
                  <Text style={ui.heading}>
                    {original.invoice} · {original.total.toFixed(2)} ·{" "}
                    {t("Due", "বাকি")} {original.due.toFixed(2)}
                  </Text>
                  {original.review === "delivery" && (
                    <Text style={ui.detail}>
                      {t("Delivery", "ডেলিভারি")} · {original.fulfillmentStatus?.replaceAll("_", " ") ?? t("Check status", "অবস্থা যাচাই করুন")}
                      {original.deliveryFee != null && " · " + t("Fee", "ফি") + " " + original.deliveryFee.toFixed(2)}
                    </Text>
                  )}
                  {review && <Text style={ui.error}>{review}</Text>}
                </>
              ) : null}
              {original && !review ? (
                <>
                  {rows.map(row => button(
                    t("Remove","বাদ দিন")+" · "+row.name+" #"+row.id+" × "+row.quantity+" "+(row.unit||t("base units","মূল একক")),
                    () => revise(row.remove), true,
                  ))}
                  {form.action !== "void"
                    ? available
                        .map((l) =>
                          button(
                            (l.saleItemId === form.line ? "✓ " : "") +
                              l.name +
                              " · " +
                              (l.sku ?? "") +
                              " × " +
                              l.remaining + (l.baseUnit ? " "+l.baseUnit : "") +
                              (l.packFactor ? " · "+(l.packUnit||t("Pack","প্যাকেট"))+" × "+l.packFactor : "") +
                              " #" +
                              l.saleItemId,
                            () => revise(selectReversalLine(form.action,l)),
                            form.line !== l.saleItemId,
                          ),
                        )
                    : null}
                  {toggle && button(form.partial
                    ? t("Exchange whole line","সম্পূর্ণ লাইন বদল করুন")
                    : t("Exchange part of this line","এই লাইনের কিছু অংশ বদল করুন"),
                    ()=>revise(toggle),true)}
                  {editQuantity ? (
                    <>
                      {selected?.packFactor && selected.remaining>=selected.packFactor && button(
                        form.byPack?t("Use base units","মূল একক ব্যবহার করুন"):
                          t("Use whole packages","পুরো প্যাকেটে ফেরত")+" × "+selected.packFactor,
                        ()=>revise({byPack:!form.byPack,quantity:"",serialIds:[]}),true)}
                      <Field
                        label={form.byPack?t("Whole packages to return","ফেরতের পুরো প্যাকেট"):
                          selected?.weighted?t("Weight to return (up to 3 decimals)","ফেরতের ওজন (দশমিকের পর ৩ ঘর)"):
                          t("Base units to return", "ফেরতের একক")}
                        editable={!!selected && !busy}
                        value={form.quantity}
                        keyboardType={selected?.weighted?"decimal-pad":"numeric"}
                        onChangeText={(quantity) => revise({ quantity, serialIds:[] })}
                      />
                      {restock && <Text style={ui.detail}>{t("Return quantity","ফেরতের পরিমাণ")} · {restock.quantity} {selected?.baseUnit||t("base units","মূল একক")}</Text>}
                      {serialChoices && restock && <>
                        <Text style={ui.label}>{t("Returned serials","ফেরত সিরিয়াল")} · {form.serialIds?.length??0}/{restock.quantity}</Text>
                        <View style={ui.wrap}>{serialChoices.map(s=>
                          <Button key={s.id} title={(s.checked?"✓ ":"")+s.code} disabled={busy}
                            quiet={!s.checked} onPress={()=>revise(s.change)}/>)}</View>
                      </>}
                    </>
                  ) : null}
                  {next && button(t("Add another line","আরেকটি লাইন যোগ করুন"),()=>revise(next),true)}
                  {enhanced && form.action !== "void" && (
                    <ReversalOptions t={t} form={form} original={original} preview={preview}
                      busy={busy} patch={patch} revise={revise} check={checkExchange} />
                  )}
                  {!enhanced && form.action === "exchange" ? (
                    <Field
                      label={t(
                        "Cash difference (+ collect, − pay)",
                        "নগদ পার্থক্য (+ নিন, − দিন)",
                      )}
                      value={form.amount}
                      editable={!busy}
                      onChangeText={(amount) => patch({ amount, pin: "" })}
                    />
                  ) : null}
                  {(!enhanced || form.action === "void") && <Text style={ui.detail}>
                    {t(
                      "Resalable stock only. Verify goods and cash with the original sale.",
                      "বিক্রয়যোগ্য পণ্য ও নগদ মূল চালানের সাথে মিলিয়ে নিন।",
                    )}
                  </Text>}
                  <Field
                    label={t("Reason", "কারণ")}
                    value={form.reason}
                    maxLength={180}
                    editable={!busy}
                    onChangeText={(reason) => patch({ reason, pin: "" })}
                  />
                  {ready && <Field
                    label={t("Your manager PIN", "ম্যানেজার পিন")}
                    value={form.pin}
                    editable={!busy}
                    secureTextEntry
                    keyboardType="number-pad"
                    maxLength={8}
                    onChangeText={(pin) => patch({ pin })}
                  />}
                </>
              ) : null}
            </>
          ) : (
            <>
              {rights?.commission && <SalesCredit team={rights.commission} choice={form.staff}
                t={t} busy={busy} onChange={staff=>patch({staff})}
                labels={basket.items.map((i,index)=>(index+1)+". "+(lineNames?.[index] ?? "#"+i.variantId)+" × "+i.quantity)}/>}
              {form.action === "tenders" && !!basket.customerId && <Text style={ui.detail}>
                {t("Customer", "গ্রাহক")} · {customerName} #{basket.customerId}
              </Text>}
              {tender && rights && <TenderOptions t={t} busy={busy} form={form} basket={basket}
                rights={rights} preview={pricing} patch={patch} check={checkPrices}/>}
              {form.action !== "tenders" && <>
              {form.action === "store_credit" || form.action === "loyalty_points" ? (
                <Text style={ui.detail}>{t("Deduct from customer","গ্রাহকের ব্যালেন্স থেকে কাটুন")} · {customerName} #{basket.customerId}</Text>
              ) : null}
              {rights?.split ? (
                <Field
                  label={t("Cash portion (optional)", "নগদ অংশ (ঐচ্ছিক)")}
                  value={form.amount}
                  editable={!busy}
                  keyboardType="decimal-pad"
                  onChangeText={(amount) => patch({ amount })}
                />
              ) : null}
              <Text style={ui.heading}>
                {labels[form.action]} · {tender ? (tender.balance == null ? t("Check amounts", "পরিমাণ যাচাই করুন") : tender.balance.toFixed(2)) :
                  (basket.total - cash).toFixed(2)}
              </Text>
              {form.action === "loyalty_points" && rights?.redemption ? (
                <Text style={ui.label}>
                  {redemptionPoints(basket.total,cash,rights.redemption)} {t("points","পয়েন্ট")}
                  {" · "}{t("Value per point","প্রতি পয়েন্টের মূল্য")} {rights.redemption.rate}
                  {" · "}{t("Minimum","সর্বনিম্ন")} {rights.redemption.min}
                  {rights.redemption.max != null && " · " + t("Maximum","সর্বোচ্চ") + " " + rights.redemption.max}
                </Text>
              ) : null}
              </>}
            </>
          )}
          {(reverse ? ready : assignmentReady(form.staff,basket.items.length,rights?.commission)) && !changed && (!tender || tender.ready)
            ? button(
                form.action === "tenders" ? t("Confirm payment","পেমেন্ট নিশ্চিত করুন") :
                  t("Confirm", "নিশ্চিত করুন") + " · " + labels[form.action],
                () =>
                  act(async () => {
                    set({...form, pin: "", giftCode: "", pricingPin: ""});
                    const cmd = tradeCommand(form, basket, original, rights?.redemption);
                    present(await api.write(cmd));
                  }),
              )
            : null}
          {button(
            t("Back", "ফিরুন"),
            () => {
              set(undefined);
              fail("");
            },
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
