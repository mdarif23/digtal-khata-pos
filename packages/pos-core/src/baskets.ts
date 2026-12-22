import type { BasketDiscount, BasketPricing } from "./trade.js";
export type BasketLine = { discount?:BasketDiscount; variantId: number; quantity: number };
export type BasketClaim = BasketLine & { soldByWeight?:boolean; productName: string; unit: string; sku: string | null };
export type BasketResult =
  | { action:"convert"; key:string; id:number; quoteNumber:string; invoice:string; saleId:number; total:number }
  | { action:"transition"; key:string; id:number; quoteNumber:string; status:string }
  | (BasketPricing & { action:"hold"; key:string; id:number; name:string; items:BasketLine[] })
  | (BasketPricing & { action:"retrieve"; key:string; id:number; items:BasketClaim[] })
  | { action:"quote"; key:string; id:number; quoteNumber:string; total:number };
export type BasketReview = { savings?:number; review:string; total:number; vat:number };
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
export type BranchQuoteDetail = BranchQuote & {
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
      same(item.discount,saved[i]?.discount));
}
