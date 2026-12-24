import { blankTrade, type Basket, type ExchangePreview, type Original, type TradeForm } from "@ezpos/pos-core";

// Keep this snapshot in memory only. A different replacement or customer can
// produce the same total, so comparing only the amount would keep stale consent.
export function exchangeContext(basket: Basket, sale: Original) {
  return JSON.stringify([sale.saleId, sale.invoice, basket]);
}

// A single invoice can allow different destinations for a return and an
// exchange surplus. Never infer an additional payout method from its tenders.
export function settlement(original: Original, action: TradeForm["action"], preview?: ExchangePreview) {
  const refund = action === "return" || (action === "exchange" && preview && preview.difference < 0);
  const collect = action === "exchange" && preview && preview.difference > 0;
  const refunds = refund ? (original.refundMethods ?? []).filter(m =>
    m === "cash" || m === "original_payment" ||
      (action === "return" && (m === "original_tenders" || m === "store_credit")),
  ) : [];
  const collections = collect ? (original.collectionMethods ?? []).filter(m =>
    m === "cash" || m === "card" || m === "bangla_qr",
  ) : [];
  return {
    refunds, collections,
    unavailable: !!((refund && !refunds.length) || (collect && !collections.length)),
  };
}

export function newTradeForm(action: TradeForm["action"], sale?: Original): TradeForm {
  const next = { ...blankTrade, action };
  if (sale && (action === "exchange" || action === "return")) {
    next.category = "customer_request";
    next.disposition = "restock";
    const { refunds } = settlement(sale, action);
    if (refunds.includes("original_tenders")) next.refundMethod = "original_tenders";
    else if (refunds.length) next.refundMethod = refunds[0];
  }
  return next;
}

// Changing stock, quantities or condition invalidates the approved difference.
export function reviseSelection(form: TradeForm, change: Partial<TradeForm>) {
  const next = { ...form, ...change, amount: "", pin: "" };
  if (next.category === "damaged" && next.disposition === "restock") next.disposition = "damaged";
  if (form.action === "exchange") {
    delete next.refundMethod;
    delete next.collectionMethod;
    delete next.reference;
    delete next.externalConfirmed;
  }
  return next;
}

export function quotedExchange(form: TradeForm, sale: Original, preview: ExchangePreview) {
  const next = reviseSelection(form, {});
  const { refunds, collections } = settlement(sale, form.action, preview);
  next.amount = preview.difference.toFixed(2);
  if (refunds.length) next.refundMethod = refunds.includes("cash") ? "cash" : refunds[0];
  if (collections.length) next.collectionMethod = collections.includes("cash") ? "cash" : collections[0];
  return next;
}

export function canApprove(form: TradeForm, sale: Original, preview?: ExchangePreview) {
  if (sale.review) return false;
  if (form.action === "void") return !!sale.canVoid;
  if (!form.line && !form.savedLines?.length) return false;
  if (form.category === "damaged" && form.disposition === "restock") return false;
  if (form.action === "exchange" && (!preview || form.amount !== preview.difference.toFixed(2))) return false;
  const { refunds, collections, unavailable } = settlement(sale, form.action, preview);
  if (unavailable) return false;
  if (refunds.length && (!form.refundMethod || !refunds.includes(form.refundMethod))) return false;
  if (collections.length && (!form.collectionMethod || !collections.includes(form.collectionMethod))) return false;
  if (!form.collectionMethod || form.collectionMethod === "cash") return true;
  return !!form.externalConfirmed && /^[^\u0000-\u001f\u007f]{3,80}$/.test(form.reference?.trim() ?? "");
}
