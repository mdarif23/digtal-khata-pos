import { redemptionPoints, type TradeRights } from "./trade.js";
import type { BasketDiscount, BasketPricing } from "./trade.js";
export type BasketLine = {
  discount?:BasketDiscount; variantId:number; quantity:number;
  batchId?:number; serialNumbers?:string[];
  uomConversionId?:number;conversionFactor?:number;
  priceOverride?:{unitPrice:number;reason:string};
};
export type QuotationExtras = {
  delivery?:{zoneId:number;name:string;phone:string;address:string;instructions?:string|undefined};
  charges?:{label:string;amount:number}[];
};
type QuotationFees={deliveryFee?:number;charges?:QuotationExtras["charges"]};
export function basketLine(variantId:number,row:{
  uomConversionId?:number|null|undefined;conversionFactor?:number|null|undefined;
  quantity:number;discount?:BasketDiscount|null|undefined;batchId?:number|null|undefined;
  serialNumbers?:string[]|undefined;priceOverride?:{unitPrice:number;reason?:string|undefined}|null|undefined;
}):BasketLine {
  return {variantId,quantity:row.quantity,...(row.discount?.value && {discount:row.discount}),
    ...(row.uomConversionId && {uomConversionId:row.uomConversionId,conversionFactor:row.conversionFactor??0}),
    ...(row.batchId && {batchId:row.batchId}),...(row.serialNumbers?.length && {serialNumbers:row.serialNumbers}),
    ...(row.priceOverride && {priceOverride:{unitPrice:row.priceOverride.unitPrice,reason:row.priceOverride.reason?.trim()??""}})};
}
export type BasketClaim = BasketLine & { batch?:string; soldByWeight?:boolean; productName: string; unit: string; sku: string | null };
export type HoldContext = QuotationExtras & { customer?:{id:number;name:string;suffix:string|null} };
export const quoteMethods=["due","store_credit","loyalty_points"] as const;
export type QuoteMethod=typeof quoteMethods[number];
type QuotePayment={method:QuoteMethod;cash:number;points?:number};
export const gatewayMethods=["card","bangla_qr"] as const;
export type GatewayMethod=typeof gatewayMethods[number];
export type VerifiedQuotation={
  action:"verified";key:string;id:number;quoteNumber:string;transactionId:string;total:number;
  cash:number;balance:number;method:GatewayMethod;invoice?:string;saleId?:number;code?:string;
  status:"pending"|"review"|"completed"|"cancelled"|"failed"|"refunded";
};
export function paymentOpen(result:VerifiedQuotation){
  return result.status==="pending" || result.status==="review";
}
export function verifiedPortion(total:number,text:string,method:GatewayMethod,gateways:BasketMenu["gateways"]) {
  if(!gateways?.[method] || !/^\d{1,8}(?:\.\d{1,2})?$/.test(text.trim()||"0")) return;
  const cash=Number(text);
  const balance=(Math.round(total*100)-Math.round(cash*100))/100;
  if(!Number.isFinite(balance) || balance<=0 || (cash && !gateways.split) ||
    (method==="bangla_qr" && (balance<10 || balance>500000))) return;
  return {cash,balance};
}
export type BasketResult =
  | VerifiedQuotation
  | { action:"convert"; payment?:QuotePayment; balance?:number; key:string; id:number; quoteNumber:string; invoice:string; saleId:number; total:number }
  | { action:"transition"; key:string; id:number; quoteNumber:string; status:string }
  | (BasketPricing & HoldContext & { action:"hold"; key:string; id:number; name:string; items:BasketLine[] })
  | (BasketPricing & HoldContext & { action:"retrieve"; key:string; id:number; items:BasketClaim[] })
  | { action:"quote"; key:string; id:number; quoteNumber:string; total:number };
export type BasketReview = QuotationFees & {
  packages?:{name:string;quantity:number;unit:string;factor:number;price:number}[];
  savings?:number; review:string; total:number; vat:number };
export type BranchQuote = { id:number; number:string; status:string; total:number };
export type BasketMenu = {
  packQuotes?:boolean;
  receipts?:boolean;
  convert?:boolean;
  shiftId?:number|null;
  handoff?:boolean;
  gateways?:Pick<TradeRights,GatewayMethod|"split">;
  methods?:Pick<TradeRights, QuoteMethod|"redemption">;
  receiptFilters?:boolean;
  holds:{compatibility?:"shared"|"installed"|"web";delivery?:boolean;id:number;name:string;count:number;createdAt:string}[];
  quotes:BranchQuote[];
  waiting:BasketResult|null;
  create:boolean;
  view:boolean;
};
export type BranchQuoteDetail = BranchQuote & QuotationFees & {
  business?:string; currency?:string;
  packaged?:boolean;
  linkedCustomer?:boolean;
  advanced?:boolean;
  selections?:{overridden:boolean;batchId?:number;serialNumbers?:string[]}[];
  saleId?:number|null;
  version:string;
  notes:string|null; customer:string|null; vat:number; discount:number; validUntil:string|null;
  items:{name:string;quantity:number;price:number;total:number}[];
};
export type CounterReceipt = {delivery?:boolean;refunded?:number;hasReturns?:boolean;id:number; invoice:string; date:string; status:string; total:number; due:number};
export type ReceiptPage = {items:CounterReceipt[];more:boolean;branch:boolean};
export type CounterReceiptDetail = CounterReceipt & {
  business?:string; currency?:string; linkAvailable?:boolean;
  discount:number; vat:number; charges:number; change:number;
  deliveryFee?:number; chargeLines?:{label:string;amount:number}[];
  items:{name:string;variant:string|null;quantity:number;unit:string;unitPrice?:number;overridden?:boolean;total:number;serials:string[]}[];
  payments:{method:string;amount:number}[];
};
export function quotationSplit(total:number,input:string,method:QuoteMethod,methods:BasketMenu["methods"]) {
  if(!methods?.[method] || !/^\d{1,8}(?:\.\d{1,2})?$/.test(input.trim())) return;
  const cash=Number(input);
  const balance=(Math.round(total*100)-Math.round(cash*100))/100;
  if(cash<=0 || balance<=0 || !Number.isFinite(balance)) return;
  const payment:QuotePayment={method,cash};
  if(method==="loyalty_points"){
    const program=methods.redemption;
    const points=redemptionPoints(total,cash,program);
    if(!program || !points || points<program.min || (program.max!==null && points>program.max)) return;
    payment.points=points;
  }
  return {payment,balance};
}

// A delayed acknowledgement must never clear a different customer's basket.
export function matchesContext(customerId:number|null,current:QuotationExtras,saved:HoldContext) {
  const normalize=({delivery:d,charges}:QuotationExtras)=>JSON.stringify([
    d && [d.zoneId,d.name.trim(),d.phone.trim().replace(/[\s()-]/g,"").replace(/^(?:\+?88)(?=01)/,""),
      d.address.trim(),d.instructions?.trim()??""],
    charges?.map(c=>[c.label.trim(),c.amount])??[],
  ]);
  return customerId===(saved.customer?.id??null) && normalize(current)===normalize(saved);
}

export function quoteCapabilities(detail:BranchQuoteDetail) {
  return {...(detail.advanced && {advanced:true}),...(detail.packaged && {packs:true})};
}
export function mayConvert(menu:BasketMenu,quote:BranchQuoteDetail,empty:boolean) {
  return !!(empty && menu.convert && (!quote.packaged || menu.packQuotes) && menu.shiftId && !quote.saleId && quote.total>0 &&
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
      item.uomConversionId===saved[i]?.uomConversionId && item.conversionFactor===saved[i]?.conversionFactor &&
      item.batchId === saved[i]?.batchId &&
      item.priceOverride?.unitPrice === saved[i]?.priceOverride?.unitPrice &&
      item.priceOverride?.reason === saved[i]?.priceOverride?.reason &&
      JSON.stringify(item.serialNumbers??[]) === JSON.stringify(saved[i]?.serialNumbers??[]) &&
      same(item.discount,saved[i]?.discount));
}
