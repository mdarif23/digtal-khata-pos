import { useEffect, useState } from "react";
import {
  basketTradeActions, editTender, hasTenderChoice, needsPricingReview, previewCommand,
  pricingCommand, reviewedTender, startTender, tenderState, trackedReplacements, tradeCommand,
  usedBasket, type Basket, type ExchangePreview, type Original, type PricingPreview,
  type TradeForm, type TradeReceipt, type TradeRights,
} from "@ezpos/pos-core";
import { canApprove, exchangeContext, newTradeForm, quotedExchange, reviseSelection } from "../../platform/reversal";
import type { trades } from "../../platform/trade";

export type TradeProps = {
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

// Keep review tokens bound to the basket and original invoice that produced them.
// Clear sensitive input before dispatching a write. Recovery always uses the journal.
export function useTrade({ api, bn, basket, reviewRequired = false, busy, run, done }: TradeProps) {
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
  const reverse = form && ["return", "exchange", "void"].includes(form.action);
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
  const submit = (form: TradeForm) => act(async () => {
      set({...form, pin: "", giftCode: "", pricingPin: ""});
      const cmd = tradeCommand(form, basket, original, rights?.redemption);
      present(await api.write(cmd));
  });
  const recover = () => act(async () => present(await api.recover()));
  const lookup = (action: TradeForm["action"]) => act(async () => {
    chooseInvoice(action);
    const sale = await api.lookup(invoice.trim());
    chooseInvoice(action, sale);
  });
  return {
    t, labels, rights, form, invoice, search, original, pricing, result, error, pending, filled, tender, changed,
    patch, checkPrices, enhanced, preview, chooseInvoice, revise, checkExchange, reverse, ready,
    receipt: r, tracked, options, cash, submit, recover, lookup,
    reset: () => { set(undefined); fail(""); },
    begin: (action: TradeForm["action"]) => { search(""); chooseInvoice(action); fail(""); },
  };
}

export type TradeState = ReturnType<typeof useTrade>;
