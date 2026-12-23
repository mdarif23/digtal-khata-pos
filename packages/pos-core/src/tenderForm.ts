import {
  redemptionPoints, tenderBalance,
  type Basket, type PricingPreview, type TradeForm, type TradeRights,
} from "./trade.js";

const digits = (s?: string) =>
  (s ?? "").trim().replace(/[০-৯]/g, c => String(c.charCodeAt(0) - 0x09e6));

export function hasTenderChoice(basket: Basket, rights?: TradeRights | null) {
  return !!(rights?.tenders && (rights.gift_card || rights.pricingReview ||
    (rights.split && basket.customerId && (rights.store_credit || rights.loyalty_points || rights.due))));
}

export function needsPricingReview(basket: Basket) {
  return !!(basket.vatPercent || basket.items.some(i => i.markdownId || i.priceOverride?.clearance));
}

export function startTender(form: TradeForm, basket: Basket, reviewRequired = false) {
  if (!reviewRequired && !needsPricingReview(basket)) return form;
  const markdown = basket.items.find(i => i.markdownId);
  return {
    ...form,
    vatPercent: basket.vatPercent ? String(basket.vatPercent) : "",
    clearance: basket.items.some(i => i.priceOverride?.clearance),
    ...(markdown?.markdownId && { markdownId: markdown.markdownId }),
  };
}

// Any change after entering a PIN requires a fresh approval. Price changes
// additionally invalidate both the signed review and the selected amounts.
export function editTender(form: TradeForm, change: Partial<TradeForm>): TradeForm {
  const next = { ...form, pricingPin: "", ...change };
  if (("staff" in change && !!form.pricingReview) || "vatPercent" in change || "clearance" in change || "markdownId" in change) {
    delete next.pricingReview;
    delete next.approvedTotal;
    delete next.giftAmount;
    delete next.giftCode;
    delete next.creditAmount;
    delete next.loyaltyAmount;
    delete next.dueAmount;
    next.amount = "";
    // Zero means remove the offer and review the original price.
    if (!next.markdownId) delete next.markdownId;
    next.vatPercent ??= "";
  }
  if (!(Number(digits(next.giftAmount)) > 0)) delete next.giftCode;
  return next;
}

export function reviewedTender(form: TradeForm, quote: PricingPreview): TradeForm {
  return {
    ...editTender(form, {vatPercent: form.vatPercent ?? ""}),
    pricingReview: quote.review,
    approvedTotal: String(quote.total),
  };
}

export function tenderState(form: TradeForm, basket: Basket, rights: TradeRights, preview?: PricingPreview) {
  const multiple = form.action === "tenders";
  const canReview = !!rights.pricingReview && (multiple || form.action === "due");
  const reviewed = !!(canReview && preview && form.pricingReview === preview.review &&
    form.approvedTotal === String(preview.total));
  const requiresPreview = (needsPricingReview(basket) || form.vatPercent !== undefined) && !reviewed;
  const total = reviewed ? preview!.total : basket.total;
  const balance = tenderBalance(form, total);
  const customer = !!basket.customerId;
  const credit = customer && rights.store_credit && rights.split;
  const loyalty = customer && rights.loyalty_points && rights.split && !!rights.redemption;
  const due = customer && rights.due && rights.split;
  const gift = !!rights.gift_card;
  const giftUsed = Number(digits(form.giftAmount)) > 0;
  const amount = Number(digits(form.loyaltyAmount));
  const points = redemptionPoints(amount, 0, rights.redemption);
  const needsPin = reviewed && (preview!.belowMinimum || !!form.pricingManagerId?.trim() || !!form.pricingReason?.trim() || !!form.pricingPin);
  const cash = Number(digits(form.amount));
  const ready = !requiresPreview &&
    (!needsPin || ((form.pricingReason?.trim().length ?? 0) >= 3 && /^\d{4,8}$/.test(digits(form.pricingPin)))) &&
    (!multiple || (!!rights.tenders && balance === 0 &&
      (!giftUsed || (gift && !!form.giftCode?.trim())) &&
      (rights.split || !cash || cash === total) &&
      (credit || !Number(digits(form.creditAmount))) && (loyalty || !amount) &&
      (due || !Number(digits(form.dueAmount))) && (cash !== total || reviewed)));
  return { canReview, reviewed, total, balance, credit, loyalty, due, gift, giftUsed, points, ready };
}
