import type { BasketDiscount, BasketPricing } from "./trade.js";
export type BasketLine = {
  discount?:BasketDiscount; variantId:number; quantity:number;
  batchId?:number; serialNumbers?:string[];
  priceOverride?:{unitPrice:number;reason:string};
};
export type QuotationExtras = {
  delivery?:{zoneId:number;name:string;phone:string;address:string;instructions?:string|undefined};
  charges?:{label:string;amount:number}[];
};
type QuotationFees={deliveryFee?:number;charges?:QuotationExtras["charges"]};
export function basketLine(variantId:number,row:{
  quantity:number;discount?:BasketDiscount|null|undefined;batchId?:number|null|undefined;
  serialNumbers?:string[]|undefined;priceOverride?:{unitPrice:number;reason?:string|undefined}|null|undefined;
}):BasketLine {
  return {variantId,quantity:row.quantity,...(row.discount?.value && {discount:row.discount}),
    ...(row.batchId && {batchId:row.batchId}),...(row.serialNumbers?.length && {serialNumbers:row.serialNumbers}),
    ...(row.priceOverride && {priceOverride:{unitPrice:row.priceOverride.unitPrice,reason:row.priceOverride.reason?.trim()??""}})};
}
export type BasketClaim = BasketLine & { batch?:string; soldByWeight?:boolean; productName: string; unit: string; sku: string | null };
export type BasketResult =
  | { action:"convert"; key:string; id:number; quoteNumber:string; invoice:string; saleId:number; total:number }
  | { action:"transition"; key:string; id:number; quoteNumber:string; status:string }
  | (BasketPricing & { action:"hold"; key:string; id:number; name:string; items:BasketLine[] })
  | (BasketPricing & { action:"retrieve"; key:string; id:number; items:BasketClaim[] })
  | { action:"quote"; key:string; id:number; quoteNumber:string; total:number };
export type BasketReview = QuotationFees & { savings?:number; review:string; total:number; vat:number };
export type BranchQuote = { id:number; number:string; status:string; total:number };
export type BasketMenu = {
  receipts?:boolean;
  convert?:boolean;
  shiftId?:number|null;
  holds:{id:number;name:string;count:number;createdAt:string}[];
  quotes:BranchQuote[];
  waiting:BasketResult|null;
  create:boolean;
  view:boolean;
};
export type BranchQuoteDetail = BranchQuote & QuotationFees & {
  advanced?:boolean;
  selections?:{overridden:boolean;batchId?:number;serialNumbers?:string[]}[];
  saleId?:number|null;
  version:string;
  notes:string|null; customer:string|null; vat:number; discount:number; validUntil:string|null;
  items:{name:string;quantity:number;price:number;total:number}[];
};
export type CounterReceipt = {delivery?:boolean;id:number; invoice:string; date:string; status:string; total:number; due:number};
export type ReceiptPage = {items:CounterReceipt[];more:boolean;branch:boolean};
export type CounterReceiptDetail = CounterReceipt & {
  discount:number; vat:number; charges:number; change:number;
  deliveryFee?:number; chargeLines?:{label:string;amount:number}[];
  items:{name:string;variant:string|null;quantity:number;unit:string;unitPrice?:number;overridden?:boolean;total:number;serials:string[]}[];
  payments:{method:string;amount:number}[];
};
export function mayConvert(menu:BasketMenu,quote:BranchQuoteDetail,empty:boolean) {
  return !!(empty && menu.convert && menu.shiftId && !quote.saleId && quote.total>0 &&
    (quote.status==="sent" || quote.status==="accepted"));
}
export type QuoteAction="sent"|"accepted"|"rejected"|"cancelled";
export function quoteActions(status:string):readonly QuoteAction[] {
  if (status==="draft") return ["sent","accepted","rejected","cancelled"] as const;
  if (status==="sent") return ["accepted","rejected","cancelled"] as const;
  if (status==="accepted") return ["cancelled"] as const;
  return [];
}
export function matchesHold(items: BasketLine[], saved: BasketLine[], pricing:BasketPricing={}, held:BasketPricing={}) {
  const same = (a?:BasketDiscount,b?:BasketDiscount) => a?.type===b?.type && a?.value===b?.value;
  return same(pricing.discount,held.discount) && pricing.couponCode===held.couponCode &&
    items.length === saved.length && items.every((item, i) =>
      item.variantId === saved[i]?.variantId && item.quantity === saved[i]?.quantity &&
      item.batchId === saved[i]?.batchId &&
      item.priceOverride?.unitPrice === saved[i]?.priceOverride?.unitPrice &&
      item.priceOverride?.reason === saved[i]?.priceOverride?.reason &&
      JSON.stringify(item.serialNumbers??[]) === JSON.stringify(saved[i]?.serialNumbers??[]) &&
      same(item.discount,saved[i]?.discount));
}
