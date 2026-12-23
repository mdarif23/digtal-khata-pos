export type BasketDiscount = {type:"percentage"|"fixed"; value:number};
export type BasketPricing = {discount?:BasketDiscount;couponCode?:string};
export type InstalledExtras = {
  delivery?: {zoneId:number;quotedFee:number;name:string;phone:string;address:string;instructions?:string|undefined};
  charges?: {label:string;amount:number}[];
};
export type TradeLine = {
  trackedPackSize?: number;
  batchId?: number;
  batchScan?: string;
  serialNumbers?: string[];
  markdownId?:number;
  priceOverride?: {unitPrice:number;reason:string;clearance?:boolean};
  discount?: BasketDiscount;
  variantId: number;
  quantity: number;
  uomConversionId: number | null;
};
export type TenderRow =
  | { method:"gift_card"; amount:number; code:string }
  | { method:"store_credit"|"due"; amount:number }
  | { method:"loyalty_points"; amount:number; points:number };
export type TenderSummary = {method:TenderRow["method"]; amount:number; points?:number};
export type SalesTeam = {
  required: boolean;
  people: {userId:number; fullName:string}[];
};
export type SaleCredit = {
  shares?: {userId:number;shareBps:number}[];
  lines?: (number|null)[];
};
export type StaffChoice = {
  primary?:number;
  secondary?:number;
  primaryPercent?:string;
  lines?: (number|null)[];
};
export function primaryPercentBps(value?:string){
  const raw=digits(value);
  if(!/^\d{1,2}(\.\d{1,2})?$/.test(raw)) return 0;
  return Math.round(Number(raw)*100);
}
export function assignmentReady(c:StaffChoice|undefined,count:number,team?:SalesTeam){
  if(!c) return !team?.required;
  const available=(v:number)=>id(v) && (!team || team.people.some(p=>p.userId===v));
  if(c.primary && !available(c.primary)) return false;
  if(c.secondary && (!c.primary || c.primary===c.secondary || !available(c.secondary) ||
     !primaryPercentBps(c.primaryPercent))) return false;
  if(c.lines && (c.lines.length!==count || c.lines.some(v=>v!==null && !available(v)))) return false;
  return !team?.required || !!c.primary || !!c.lines?.every(Boolean);
}
function creditFields(c:StaffChoice|undefined,count:number):{commission?:SaleCredit}{
  if(!c) return {};
  if(!assignmentReady(c,count)) throw Error("Choose distinct salespeople and check the commission percentage.");
  const credit:SaleCredit={};
  if(c.primary){
    const bps=c.secondary ? primaryPercentBps(c.primaryPercent) : 10000;
    credit.shares=[{userId:c.primary,shareBps:bps}];
    if(c.secondary) credit.shares.push({userId:c.secondary,shareBps:10000-bps});
  }
  if(c.lines?.some(Boolean)) credit.lines=c.lines;
  return credit.shares || credit.lines ? {commission:credit} : {};
}

// Persist only numeric assignments. Names and staff lists are session data.
function checkedCredit(c:SaleCredit,count?:number):SaleCredit{
  const {shares,lines}=c;
  const valid=(v:number)=>id(v) && v<=2147483647;
  if(shares && (!Array.isArray(shares) || !shares.length || shares.length>10 ||
    shares.some(s=>!valid(s.userId) || !id(s.shareBps)) ||
    new Set(shares.map(s=>s.userId)).size!==shares.length ||
    shares.reduce((sum,s)=>sum+s.shareBps,0)!==10000)) throw invalid();
  if(lines && (!Array.isArray(lines) || lines.length>100 || (count!==undefined && lines.length!==count) ||
    lines.some(n=>n!==null && !valid(n)))) throw invalid();
  if(!shares && !lines?.some(Boolean)) throw invalid();
  return {...(shares && {shares:shares.map(({userId,shareBps})=>({userId,shareBps}))}),
    ...(lines && {lines:[...lines]})};
}
type ReviewOptions = {
  vatPercent?:number;
  markdownId?:number;
  clearance?:boolean;
};
type ReviewedPayment = ReviewOptions & {
  commission?: SaleCredit;
  pricingReview?:string;
  pricingManagerId?:number;
  pricingPin?:string;
  pricingReason?:string;
};
export type PricingCommand = Omit<Basket,"total"> & ReviewOptions & { action:"previewPricing"; commission?:SaleCredit };
export type PricingPreview = {
  total:number; vat:number; usesTaxRules:boolean; review:string; belowMinimum:boolean;
  markdown?:{id:number;price:number};
};
export function isPricingPreview(v:unknown): v is PricingPreview {
  const p=v as Partial<PricingPreview> | null;
  return !!p && money(p.total) && p.total>0 && money(p.vat) && typeof p.usesTaxRules==="boolean" &&
    typeof p.belowMinimum==="boolean" && typeof p.review==="string" && !!p.review &&
    (p.markdown===undefined || (!!p.markdown && id(p.markdown.id) && money(p.markdown.price)));
}
const digits = (v?:string) => (v??"").trim().replace(/[০-৯]/g,c=>String(c.charCodeAt(0)-0x09e6));
function entered(v?:string) {
  const s=digits(v);
  return !s ? 0 : /^\d+(\.\d{1,2})?$/.test(s) && money(Number(s)) ? Number(s) : NaN;
}
export function tenderBalance(f:TradeForm,total:number): number|null {
  const values=[f.amount,f.giftAmount,f.creditAmount,f.dueAmount,f.loyaltyAmount].map(entered);
  if(!money(total) || values.some(v=>!money(v))) return null;
  return (cents(total)-values.reduce((sum,v)=>sum+cents(v),0))/100;
}
function allocations(f:TradeForm, basket:Basket, program?:Redemption|null):TenderRow[] {
  if(tenderBalance(f,basket.total)!==0) throw Error("The payment amounts must match the reviewed total.");
  const rows:TenderRow[]=[];
  const gift=entered(f.giftAmount), credit=entered(f.creditAmount), due=entered(f.dueAmount), loyalty=entered(f.loyaltyAmount);
  const raw=f.giftCode?.trim()??"";
  if(gift || raw) {
    const code=raw.replace(/[ -]/g,"").toUpperCase();
    if(!gift || raw.length>32 || !/^[A-Za-z0-9 -]+$/.test(raw) || !/^[2-9A-HJ-NP-Z]{12}$/.test(code))
      throw Error("Enter a valid gift card code and amount.");
    rows.push({method:"gift_card",amount:gift,code});
  }
  if((credit || due || loyalty) && !id(basket.customerId)) throw Error("Choose a customer for credit, points or due.");
  if(credit) rows.push({method:"store_credit",amount:credit});
  if(loyalty) {
    const points=redemptionPoints(loyalty,0,program);
    if(!program || !money(points) || points<=0 || points<program.min ||
        (program.max!==null && points>program.max) || cents(points*program.rate)!==cents(loyalty))
      throw Error("Check the loyalty rate and redemption limits.");
    rows.push({method:"loyalty_points",amount:loyalty,points});
  }
  if(due) rows.push({method:"due",amount:due});
  return rows;
}
export function pricingCommand(f:TradeForm, basket:Basket):PricingCommand {
  const {total:_,vatPercent:prior,items,...base}=basket;
  const vatPercent=entered(f.vatPercent??String(prior??0));
  if(!money(vatPercent) || vatPercent>100 || !items.length) throw Error("Check the VAT percentage and basket.");
  if(f.clearance && !items.some(i=>i.priceOverride)) throw Error("Choose a price override for clearance.");
  if(f.markdownId!=null && (!id(f.markdownId) || items.filter(i=>i.batchId).length!==1))
    throw Error("Select a single batch to use the markdown.");
  return {...base,...creditFields(f.staff,items.length),action:"previewPricing",items:items.map(({markdownId:__,priceOverride,...line})=>({
    ...line,...(priceOverride && {priceOverride:{unitPrice:priceOverride.unitPrice,reason:priceOverride.reason}}),
  })),...(vatPercent && {vatPercent}),...(f.clearance && {clearance:true}),...(f.markdownId && {markdownId:f.markdownId})};
}
function reviewPayment(f:TradeForm,basket:Basket):Basket & ReviewedPayment {
  const pin=digits(f.pricingPin),reason=f.pricingReason?.trim(),manager=digits(f.pricingManagerId);
  if(!f.pricingReview && !f.approvedTotal && !pin && !manager && !reason && !f.clearance && !f.markdownId &&
      !digits(f.vatPercent) && !basket.vatPercent && !basket.items.some(i=>i.markdownId || i.priceOverride?.clearance)) return basket;
  const total=entered(f.approvedTotal);
  if(!f.pricingReview || !money(total) || !total) throw Error("Review current prices before payment.");
  if((pin || manager || reason) && (!/^\d{4,8}$/.test(pin) || !reason || reason.length<3 || reason.length>180 ||
      (manager && (!/^\d+$/.test(manager) || !id(Number(manager))))))
    throw Error("Check the manager ID, PIN and approval reason.");
  const {action:_,...quote}=pricingCommand(f,basket);
  return {...quote,total,pricingReview:f.pricingReview,...(pin && reason && {pricingPin:pin,pricingReason:reason}),
    ...(manager && {pricingManagerId:Number(manager)})};
}
export type Tender = "due" | "card" | "bangla_qr" | "store_credit" | "loyalty_points";
export type Redemption = { rate: number; min: number; max: number | null };
export type CustomerTransaction = {
  delivery?: boolean;
  id: number;
  invoice: string;
  date: string;
  status: string;
  total: number;
  due: number;
  refunded: number;
  payments: { method: string; amount: number }[];
};
export type CustomerHistory = { entries: CustomerTransaction[]; more: boolean };
export type Reversal = "return" | "exchange" | "void";
export const returnCategories = ["customer_request","wrong_item","damaged","quality_issue","other"] as const;
export const returnDispositions = ["restock","inspection","damaged"] as const;
export type ReturnCategory = typeof returnCategories[number];
export type ReturnDisposition = typeof returnDispositions[number];
export type RefundMethod = "cash" | "original_tenders" | "store_credit" | "original_payment";
export type CollectionMethod = "cash" | "card" | "bangla_qr";
type ReturnOptions = {
  category?: ReturnCategory;
  disposition?: ReturnDisposition;
  refundMethod?: RefundMethod;
};
type CollectionOptions = {
  collectionMethod?: CollectionMethod;
  externalConfirmed?: boolean;
  reference?: string;
};
export type ExchangePreview = {difference:number;replacementTotal:number;returnTotal:number};
export type TradeRights = Record<Tender | Reversal | "split", boolean> & {
  tenders?:boolean;
  gift_card?:boolean;
  trackedTenders?:boolean;
  commission?: SalesTeam;
  pricingReview?:boolean;
  reversalOptions?: boolean;
  redemption?: Redemption | null;
  trackedExchange?: boolean;
  trackedPacks?: boolean;
  exchangePriceOverride?: boolean;
  exchangeCharges?: boolean;
  trackedExtras?: boolean;
  trackedPriceOverride?: boolean;
  trackedCustomerPayment?: boolean;
  trackedVerifiedPayment?: boolean;
};
export type Original = {
  review?: "delivery" | "allocation" | "tender";
  canVoid?: boolean;
  fulfillmentStatus?: string | null;
  deliveryFee?: number;
  refundMethods?: RefundMethod[];
  collectionMethods?: CollectionMethod[];
  multiLine?: boolean;
  saleId: number;
  invoice: string;
  total: number;
  due: number;
  cashOnly: boolean;
  lines: {
    saleItemId: number;
    name: string;
    sku: string | null;
    quantity: number;
    remaining: number;
    canExchangePart?: boolean;
    weighted?: boolean;
    baseUnit?: string | null;
    packUnit?: string | null;
    packFactor?: number | null;
    returnSerials?: {id:number;code:string}[];
  }[];
};
type Restock = { saleItemId: number; quantity: number; packFactor?: number; serialIds?:number[] };
export type TradeWrite = { shiftId: number } & (
  | (Basket & ReviewedPayment & { action:"tenders"; cash:number; tenders:TenderRow[]; points?:never })
  | (BasketPricing & InstalledExtras & ReviewedPayment & {
      action: Tender;
      points?: number;
      total: number;
      cash: number;
      items: TradeLine[];
      customerId: number | null;
    })
  | ({ saleId: number; invoice: string; pin: string; reason: string } & (
      | (Restock & ReturnOptions & { action: "return"; additional?: Restock[] })
      | ReturnOptions & CollectionOptions & {
          action: "exchange";
          saleItemId: number;
          additional?: number[];
          partial?: Restock[];
          replacements: TradeLine[];
          charges?: InstalledExtras["charges"];
          discount?: BasketDiscount;
          couponCode?: string;
          reviewedTotal?: number;
          customerId?: number | null;
          difference: number;
        }
      | { action: "void" }
    ))
);
export type ExchangePreviewCommand = Omit<Extract<TradeWrite,{action:"exchange"}>,
  "pin" | "reason" | "action" | "difference" | "refundMethod" | keyof CollectionOptions> & {action:"previewExchange"};
export type TradeReceipt = {
  commission?:SaleCredit;
  tenders?:TenderSummary[];
  storeCredit?: number;
  cashIn?: number;
  externalIn?: number;
  collectionMethod?: CollectionMethod;
  category?: ReturnCategory;
  disposition?: ReturnDisposition;
  key: string;
  action: Tender | Reversal | "cancelled" | "tenders";
  shiftId: number | null;
  status:
    | "pending"
    | "review"
    | "completed"
    | "cancelled"
    | "failed"
    | "refunded";
  saleId?: number;
  invoice?: string;
  total?: number;
  cash?: number;
  due?: number;
  transactionId?: string;
  code?: string | null;
  providerAmount?: number;
  redeemed?: number;
  points?: number;
  refundId?: number;
  refundTotal?: number;
  cashOut?: number;
  electronic?: number;
  receivableReduction?: number;
  replacementId?: number;
  replacement?: string;
  difference?: number;
};
export type TradeHistory = {
  pending?: {
    commission?:SaleCredit;
    key: string;
    action: TradeWrite["action"];
    shiftId: number;
    total?: number;
    cash?: number;
    tenders?:TenderSummary[];
    points?: number;
    saleId?: number;
    invoice?: string;
    difference?: number;
    collectionMethod?: CollectionMethod;
    refundMethod?: RefundMethod;
  };
  last?: TradeReceipt;
};
export const usedBasket = (r: TradeReceipt) =>
  r.status === "completed" &&
  ["due", "card", "bangla_qr", "tenders", "exchange", "store_credit", "loyalty_points"].includes(r.action);
const cents = (v: number) => Math.round(v * 100);
const money = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isFinite(v) &&
  v >= 0 &&
  v <= 99999999.99 &&
  Math.abs(v * 100 - cents(v)) < 0.00001;
const id = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const invalid = () => Error("Check the original transaction on this register.");
// A pending key survives reloads. Never store a PIN, customer, reason or gateway link.
export function tradeJournal(
  read: () => TradeHistory,
  save: (s: TradeHistory) => void,
) {
  const clear = () => {
    if (read().pending) throw invalid();
  };
  function start(cmd: TradeWrite & { key: string }) {
    clear();
    const { key, action, shiftId } = cmd;
    if (!key || !id(shiftId)) throw invalid();
    const pending: NonNullable<TradeHistory["pending"]> = {
      key,
      action,
      shiftId,
    };
    if ("items" in cmd) {
      if (
        !money(cmd.cash) ||
        !money(cmd.total) ||
        (cmd.action==="tenders" ? cmd.total<=0 || cmd.cash>cmd.total : cmd.cash>=cmd.total) ||
        !cmd.items.length ||
        (["due", "store_credit", "loyalty_points"].includes(action) && !id(cmd.customerId)) ||
        (action === "loyalty_points" && (!money(cmd.points) || cmd.points <= 0))
      )
        throw invalid();
      if (action === "loyalty_points" && cmd.points) pending.points = cmd.points;
      if(cmd.action==="tenders"){
        if(!Array.isArray(cmd.tenders) || new Set(cmd.tenders.map(t=>t.method)).size!==cmd.tenders.length ||
            cmd.tenders.some(t=>!money(t.amount) || !t.amount || !["gift_card","due","store_credit","loyalty_points"].includes(t.method) ||
              (t.method!=="gift_card" && !id(cmd.customerId)) ||
              (t.method==="loyalty_points" && (!money(t.points) || !t.points))) ||
            cmd.tenders.reduce((sum,t)=>sum+cents(t.amount),cents(cmd.cash))!==cents(cmd.total)) throw invalid();
        pending.tenders=cmd.tenders.map(t=>({method:t.method,amount:t.amount,...(t.method==="loyalty_points" && {points:t.points})}));
      }
      if(cmd.commission) pending.commission=checkedCredit(cmd.commission,cmd.items.length);
      pending.cash = cmd.cash;
      pending.total = cmd.total;
    } else {
      if (
        !id(cmd.saleId) ||
        !cmd.invoice ||
        !/^\d{4,8}$/.test(cmd.pin) ||
        cmd.reason.trim().length < 3
      )
        throw invalid();
      pending.saleId = cmd.saleId;
      pending.invoice = cmd.invoice;
      if (cmd.action !== "void" && cmd.refundMethod) pending.refundMethod = cmd.refundMethod;
      if (cmd.action === "exchange") {
        pending.difference = cmd.difference;
        if (cmd.collectionMethod) pending.collectionMethod = cmd.collectionMethod;
      }
    }
    save({ ...read(), pending });
  }
  function resolve(r: TradeReceipt, recovery: boolean) {
    const p = read().pending;
    if (!p || !r || p.key !== r.key) throw invalid();
    if (r.action === "cancelled") {
      if (!recovery || r.shiftId !== null || r.status !== "cancelled")
        throw invalid();
    } else {
      if (
        p.action !== r.action ||
        p.shiftId !== r.shiftId ||
        p.total !== r.total ||
        p.cash !== r.cash
      )
        throw invalid();
      if(p.commission || r.commission) {
        if(!p.commission || !r.commission ||
           JSON.stringify(checkedCredit(r.commission))!==JSON.stringify(p.commission)) throw invalid();
        r={...r,commission:p.commission};
      }
      if (p.saleId && (r.saleId !== p.saleId || r.invoice !== p.invoice))
        throw invalid();
      if(r.action==="tenders"){
        const rows=r.tenders;
        if(!p.tenders || !Array.isArray(rows) || rows.length!==p.tenders.length ||
            r.due!==(p.tenders.find(t=>t.method==="due")?.amount??0) ||
            p.tenders.some(t=>!rows.some(v=>v.method===t.method && v.amount===t.amount && v.points===t.points))) throw invalid();
        r={...r,tenders:p.tenders};
      }
      if (r.action === "card" || r.action === "bangla_qr") {
        if (
          !r.transactionId ||
          !money(r.providerAmount) ||
          cents(r.providerAmount) !== cents(p.total!) - cents(p.cash!)
        )
          throw invalid();
        if (r.status === "pending" || r.status === "review") return;
        if (
          !["completed", "failed", "cancelled", "refunded"].includes(r.status)
        )
          throw invalid();
      } else if (
        (r.action === "return" || r.action === "exchange") &&
        r.status === "review" &&
        id(r.refundId) &&
        r.electronic
      )
        return;
      else if (r.status !== "completed") throw invalid();
      if (r.status === "completed" && (!id(r.saleId) || !r.invoice))
        throw invalid();
      if (
        (r.action === "loyalty_points" || r.action === "store_credit") &&
        (r.due !== 0 || !money(r.redeemed) ||
          cents(r.redeemed) !== cents(p.total!) - cents(p.cash!) ||
          p.points !== r.points)
      ) throw invalid();
      if (
        r.action === "due" &&
        (!money(r.due) || cents(r.due) !== cents(p.total!) - cents(p.cash!))
      )
        throw invalid();
      if (
        r.action === "return" &&
        (!id(r.refundId) ||
          !money(r.refundTotal) ||
          !money(r.cashOut) ||
          !money(r.receivableReduction) ||
          !money(r.electronic) || !money(r.storeCredit ?? 0) ||
          cents(r.refundTotal) !==
            cents(r.cashOut) +
              cents(r.receivableReduction) +
              cents(r.electronic) + cents(r.storeCredit ?? 0))
      )
        throw invalid();
      if (
        r.action === "exchange" &&
        (!id(r.refundId) ||
          !id(r.replacementId) ||
          !r.replacement ||
          p.difference !== r.difference ||
          (p.collectionMethod !== undefined && p.collectionMethod !== r.collectionMethod) ||
          (r.collectionMethod !== undefined && r.collectionMethod !== "cash" &&
            (!money(r.externalIn) || r.externalIn !== p.difference || r.cashIn !== 0)))
      )
        throw invalid();
      // A valid total alone cannot confirm where the money went. Legacy
      // journal entries omitted these choices and retain their original checks.
      if (r.action === "return" && p.refundMethod && p.refundMethod !== "original_tenders") {
        const payout = cents(r.refundTotal!) - cents(r.receivableReduction!);
        const paid = p.refundMethod === "store_credit" ? r.storeCredit ?? 0
          : p.refundMethod === "cash" ? r.cashOut! : r.electronic!;
        if (cents(paid) !== payout) throw invalid();
      }
      if (r.action === "exchange") {
        if (p.collectionMethod === "cash" && (r.cashIn !== p.difference || r.externalIn !== 0))
          throw invalid();
        if (p.refundMethod && (!money(r.cashOut) || !money(r.electronic) ||
            cents(r.cashOut) + cents(r.electronic) !== -cents(p.difference!) ||
            (p.refundMethod === "cash" ? r.electronic : r.cashOut) !== 0))
          throw invalid();
      }
      if (r.action === "void" && !money(r.cashOut)) throw invalid();
    }
    // A gateway link, gift code or approval echoed by a misconfigured server
    // must never become part of a durable receipt.
    if(r.action==="tenders" || r.action==="due"){
      const {key,action,shiftId,status,saleId,invoice,total,cash,due}=r;
      if(!saleId || !invoice || total===undefined || cash===undefined || due===undefined) throw invalid();
      save({last:{key,action,shiftId,status,saleId,invoice,total,cash,due,
        ...(p.commission && {commission:p.commission}),
        ...(action==="tenders" && p.tenders && {tenders:p.tenders})}});
      return;
    }
    const { code: _code, ...last } = r;
    save({ last });
  }
  function reject(key: string) {
    const { pending, last } = read();
    if (pending?.key !== key) throw invalid();
    save(last ? { last } : {});
  }
  return { read, start, resolve, reject, clear };
}
type Selection = { line:number; quantity:string; byPack?:boolean; partial?:boolean; serialIds?:number[] };
export type TradeForm = Selection & ReturnOptions & CollectionOptions & {
  giftCode?:string; giftAmount?:string; creditAmount?:string; dueAmount?:string; loyaltyAmount?:string;
  vatPercent?:string; pricingManagerId?:string; pricingPin?:string; pricingReason?:string; clearance?:boolean;
  markdownId?:number; approvedTotal?:string; pricingReview?:string;
  staff?:StaffChoice;
  savedLines?: Selection[];
  action: TradeWrite["action"];
  amount: string;
  reason: string;
  pin: string;
};
export const blankTrade: TradeForm = {
  action: "due",
  amount: "",
  quantity: "1",
  reason: "",
  pin: "",
  line: 0,
};
export type Basket = BasketPricing & InstalledExtras & {
  vatPercent?:number;
  items: TradeLine[];
  customerId: number | null;
  total: number;
  shiftId: number;
};
export function adjustedBasket(basket:Basket) {
  return !!(basket.discount?.value || basket.couponCode || basket.items.some(i=>i.discount?.value));
}

export function redemptionPoints(total: number, cash: number, program?: Redemption | null) {
  if (!program || program.rate <= 0 || !money(total) || !money(cash) || cash >= total) return 0;
  const amount = (cents(total) - cents(cash)) / 100;
  return cents(amount / program.rate + Number.EPSILON) / 100;
}

export function trackedReplacements(basket: Basket) {
  return basket.items.filter(i => i.batchId != null || i.serialNumbers != null);
}

function checkTrackedLines(basket: Basket, tracked: TradeLine[]) {
  for (const item of tracked) {
    const serials = item.serialNumbers;
    const pieces = item.quantity * (item.trackedPackSize ?? 1);
    if (item.uomConversionId != null ? !id(item.uomConversionId) || !id(item.trackedPackSize) : item.trackedPackSize != null)
      throw Error("Review the tracked package size.");
    const valid = serials
      ? item.batchId == null && serials.length === pieces && serials.length <= 100 &&
        serials.every(s => s.trim() && s.length <= 100) && new Set(serials.map(s => s.trim())).size === serials.length
      : id(item.batchId);
    if (!valid || !id(item.quantity) || !id(pieces) ||
        basket.items.filter(i => i.variantId === item.variantId).length !== 1)
      throw Error("Choose one batch or distinct serial numbers for every piece.");
  }
}

export function requiresSale(basket:Basket) {
  return !!(basket.delivery || basket.charges?.length);
}
export function basketTradeActions(basket: Basket, rights?: TradeRights | null) {
  const selections = trackedReplacements(basket);
  const tracked = selections.length > 0;
  if (selections.some(i=>i.uomConversionId) && !rights?.trackedPacks) return [];
  const hasExtras = !!(basket.delivery || basket.charges?.length);
  const trackedPayment = (!basket.items.some(i=>i.priceOverride) || !!rights?.trackedPriceOverride) &&
    (!hasExtras || !!rights?.trackedExtras);
  return (["due", "tenders", "store_credit", "loyalty_points", "card", "bangla_qr", "exchange"] as const)
    .filter(action => {
      if (action === "tenders") return !!rights?.tenders && (!tracked || (trackedPayment && !!rights.trackedTenders));
      if (action === "exchange") return !basket.delivery && (!basket.charges?.length || !!rights?.exchangeCharges) &&
        (!tracked || !!rights?.trackedExchange) &&
        (!basket.items.some(i=>i.priceOverride) || !!rights?.exchangePriceOverride);
      if (action === "card" || action === "bangla_qr")
        return !tracked || (trackedPayment && !!rights?.trackedVerifiedPayment);
      return !!basket.customerId && (!tracked || (trackedPayment && !!rights?.trackedCustomerPayment));
    });
}

export type ReturnLine = Original["lines"][number];
export function selectReturnLine(line?:ReturnLine) {
  return {line:line?.saleItemId??0,byPack:false,serialIds:[],
    quantity:line && !line.weighted && !line.packFactor ? "1" : ""};
}

// Both platforms submit stock quantities. Package mode also names the
// expected historical factor so the server can reject a mismatched invoice.
export function returnQuantity(line:ReturnLine, form:Pick<TradeForm,"quantity"|"byPack">) {
  const input=form.quantity.trim().replace(/[০-৯]/g,c=>String(c.charCodeAt(0)-0x09e6));
  const factor=form.byPack ? line.packFactor : 1;
  const fractional=line.weighted && !line.packFactor && !form.byPack;
  if(!id(factor) || !(fractional ? /^\d+(?:\.\d{1,3})?$/ : /^\d+$/).test(input)) return;
  const quantity=Number(input)*factor;
  if(!Number.isFinite(quantity) || quantity<=0 || quantity>99999 || quantity>line.remaining) return;
  return {quantity,...(form.byPack && {packFactor:factor})};
}
function selectedReturn(line:ReturnLine, selection:Selection) {
  const units=returnQuantity(line,selection);
  if(!units) return;
  const ids=selection.serialIds??[];
  if(line.returnSerials && units.quantity<line.quantity){
    if(ids.length!==units.quantity || new Set(ids).size!==ids.length ||
       ids.some(n=>!line.returnSerials!.some(s=>s.id===n))) return;
    return {...units,serialIds:ids};
  }
  if(!ids.length) return units;
}
export function selectReversalLine(action: TradeForm["action"], line?: ReturnLine) {
  const partial = action === "exchange" && !!line && line.quantity !== line.remaining;
  return {
    ...selectReturnLine(line), partial, amount:"", pin:"",
    ...(partial && {quantity:""}),
  };
}

// Keep the current editor separate from saved rows. Revalidate every row
// against the invoice again at submission, including a refreshed lookup.
export function reversalLines(original: Original | undefined, form?: TradeForm) {
  const saved = form?.savedLines ?? [];
  const available = original?.lines.filter(l => l.remaining > 0 &&
    (form?.action !== "exchange" || l.quantity === l.remaining || l.canExchangePart) &&
    !saved.some(s => s.line === l.saleItemId)) ?? [];
  const selected = available.find(l => l.saleItemId === form?.line);
  const exchange = form?.action === "exchange";
  const editQuantity = form?.action === "return" || (exchange && !!form.partial);
  const toggle = exchange && selected?.canExchangePart && selected.quantity === selected.remaining
    ? {partial:!form.partial, byPack:false, serialIds:[], quantity:"", amount:"", pin:""} : undefined;
  const restock = selected && form && editQuantity ? returnQuantity(selected,form) : undefined;
  const serials=selected?.returnSerials && restock && restock.quantity<selected.quantity ? selected.returnSerials : undefined;
  const chosen=form?.serialIds??[];
  const serialChoices=serials?.map(({id,code})=>{
    const checked=chosen.includes(id);
    return {id,code,checked,change:{serialIds:checked?chosen.filter(n=>n!==id):[...chosen,id],amount:"",pin:""}};
  });
  const canAdd = original?.multiLine && form && selected && available.length > 1 &&
    saved.length < 99 && (selectedReturn(selected,form) || (exchange && !editQuantity));
  const next = canAdd ? {
    ...selectReversalLine(form.action),
    savedLines:[...saved,{line:form.line,quantity:form.quantity,byPack:!!form.byPack,partial:!!form.partial,...(chosen.length && {serialIds:chosen})}],
  } : undefined;
  const rows = saved.map(s => {
    const item = original?.lines.find(l => l.saleItemId === s.line);
    const quantity = item && (exchange && !s.partial ? item.quantity : selectedReturn(item,s)?.quantity);
    return {
      id:s.line, name:item?.name, quantity, unit:item?.baseUnit,
      remove:{savedLines:saved.filter(i => i.line !== s.line),amount:"",pin:""},
    };
  });
  return {available,selected,restock,next,rows,editQuantity,toggle,serialChoices};
}

export function isExchangePreview(raw:unknown,expectedTotal?:number):raw is ExchangePreview {
  if (!raw || typeof raw!=="object") return false;
  const {difference,replacementTotal,returnTotal}=raw as Partial<ExchangePreview>;
  return money(replacementTotal) && money(returnTotal) && typeof difference==="number" &&
    money(Math.abs(difference)) && cents(difference)===cents(replacementTotal)-cents(returnTotal) &&
    (expectedTotal===undefined || (money(expectedTotal) && cents(expectedTotal)===cents(replacementTotal)));
}

export function previewCommand(form:TradeForm,basket:Basket,original?:Original):ExchangePreviewCommand {
  if (form.action!=="exchange") throw Error("Choose an exchange.");
  const cmd=buildTrade({...form,amount:""},basket,original,null,true);
  if (cmd.action!=="previewExchange") throw invalid();
  return cmd;
}

export function tradeCommand(f:TradeForm,basket:Basket,original?:Original,program?:Redemption|null):TradeWrite {
  const cmd=buildTrade(f,basket,original,program,false);
  if (cmd.action==="previewExchange") throw invalid();
  if("items" in cmd && f.staff) return {...cmd,...creditFields(f.staff,cmd.items.length)};
  return cmd;
}

function buildTrade(
  f: TradeForm,
  basket: Basket,
  original: Original | undefined,
  program: Redemption | null | undefined,
  preview: boolean,
): TradeWrite | ExchangePreviewCommand {
  const { action, pin, reason, line } = f;
  if(action==="due" || action==="tenders") basket=reviewPayment(f,basket);
  else if(basket.vatPercent || basket.items.some(i=>i.markdownId || i.priceOverride?.clearance))
    throw Error("Use reviewed checkout for manual VAT, markdown or clearance.");
  const { shiftId, items } = basket;
  const tracked = trackedReplacements(basket);
  if (tracked.length) {
    if (action === "return" || action === "void" ||
        !money(basket.total) || basket.total <= 0)
      throw Error("Review the tracked checkout and select an available payment or exchange.");
    checkTrackedLines(basket, tracked);
    const { delivery } = basket;
    if (delivery && (!delivery.name?.trim() || delivery.name.trim().length > 100 ||
        !delivery.phone || !/^(?:\+?88)?01\d{9}$/.test(delivery.phone.replace(/[\s()-]/g,"")) ||
        !delivery.address || delivery.address.trim().length < 5 || delivery.address.trim().length > 250 ||
        (delivery.instructions?.trim().length ?? 0) > 250))
      throw Error("Check the delivery recipient, phone and address.");
  }
  const {charges}=basket;
  if ((tracked.length || action==="exchange") && charges && (charges.length>20 || charges.some(c =>
      !c.label?.trim() || c.label.trim().length>120 || !money(c.amount) || c.amount<=0)))
    throw Error("Check the charge names and amounts.");
  const overrides = items.some(i=>i.priceOverride);
  if (tracked.length || action==="exchange") for (const {priceOverride: price} of items) {
    if (price && (!money(price.unitPrice) || price.unitPrice <= 0 ||
        !price.reason?.trim() || price.reason.trim().length > 300))
      throw Error("Enter a positive price and a reason for each override.");
  }
  if((basket.delivery && action==="exchange") ||
     ((requiresSale(basket) || overrides) && (action==="return" || action==="void")))
    throw Error("Use a new sale for delivery.");
  if(basket.delivery && (!id(basket.delivery.zoneId) || !money(basket.delivery.quotedFee)))
    throw Error("Review the delivery fee.");
  if (adjustedBasket(basket) && (!money(basket.total) || basket.total <= 0))
    throw Error("Review the adjusted total first.");
  const amount = f.amount.replace(/[০-৯]/g,c=>String(c.charCodeAt(0)-0x09e6)).replace(/^−/,"-");
  if (!/^-?\d+(\.\d{1,2})?$/.test(amount || "0"))
    throw Error("Check the amount.");
  const value = Number(amount || 0);
  if(action==="tenders") {
    if(!items.length || !money(basket.total) || basket.total<=0) throw Error("Review the basket total.");
    return {...basket,action,cash:entered(f.amount),tenders:allocations(f,basket,program)};
  }
  if (action === "due" || action === "card" || action === "bangla_qr" ||
      action === "store_credit" || action === "loyalty_points") {
    if (!money(value) || value >= basket.total || !items.length)
      throw Error("Check the cash portion and total.");
    if (["due", "store_credit", "loyalty_points"].includes(action) && !id(basket.customerId))
      throw Error("Choose a customer before using credit or points.");
    if (action === "loyalty_points") {
      const points = redemptionPoints(basket.total, value, program);
      if (!program || !money(points) || !points || points < program.min ||
          (program.max !== null && points > program.max))
        throw Error("Check the loyalty redemption limits and cash portion.");
      return { ...basket, action, cash: value, points };
    }
    return { ...basket, action, cash: value };
  }
  if (original?.review || (action==="void" && original?.canVoid===false))
    throw Error("Ask a manager to review the original invoice.");
  if (!original || (!preview && (!/^\d{4,8}$/.test(pin) || reason.trim().length < 3)))
    throw Error("Enter the manager PIN and a reason.");
  const { saleId, invoice } = original;
  const base = { saleId, invoice, shiftId, pin, reason };
  if (action === "void") return { ...base, action };
  const options = {
    ...(f.category && {category:f.category}),
    ...(f.disposition && {disposition:f.disposition}),
  };
  const picks: Selection[] = [...f.savedLines ?? [], ...(line ? [f] : [])];
  if (!picks.length || picks.length > 100 || (picks.length > 1 && !original.multiLine) ||
      new Set(picks.map(p => p.line)).size !== picks.length)
    throw Error("Check the selected invoice lines.");
  const chosen = picks.map(p => {
    const item = original.lines.find(i => i.saleItemId === p.line);
    if (!item || item.remaining <= 0) throw Error("Select a returnable item.");
    return { item, pick:p };
  });
  const saleItemId = chosen[0]!.item.saleItemId;
  if (action === "exchange") {
    if (!items.length) throw Error("Add replacement items to the basket.");
    const partial: Restock[] = [];
    for (const {item,pick} of chosen) {
      if (pick.partial) {
        const units = selectedReturn(item,pick);
        if (!item.canExchangePart || !units) throw Error("Check the exchange quantity, unit and selected serials.");
        partial.push({saleItemId:item.saleItemId,...units});
      } else if (item.quantity !== item.remaining) {
        throw Error("Enter the remaining quantity to exchange.");
      }
    }
    const reviewed = !!charges?.length || overrides || tracked.length > 0 || items.some(i => !Number.isInteger(i.quantity)) || partial.length > 0;
    if (reviewed && (!original.multiLine || !money(basket.total) || basket.total <= 0))
      throw Error("Review the replacement basket on an updated register.");
    const exchange = {
      shiftId, saleId, invoice, ...options, saleItemId,
      ...(chosen.length > 1 && {additional:chosen.slice(1).map(({item}) => item.saleItemId)}),
      replacements: items,
      ...(charges?.length && {charges}),
      ...(partial.length > 0 && {partial}),
      ...((adjustedBasket(basket) || reviewed) && {
        reviewedTotal: basket.total, customerId: basket.customerId,
        ...(basket.discount && {discount:basket.discount}),
        ...(basket.couponCode && {couponCode:basket.couponCode}),
      }),
    };
    if (preview) return {...exchange,action:"previewExchange"};
    const payout = value<0 ? f.refundMethod : undefined;
    const collection = value>0 ? f.collectionMethod : undefined;
    if (payout && (!original.refundMethods?.includes(payout) || (payout!=="cash" && payout!=="original_payment")))
      throw Error("Choose a valid exchange refund method.");
    if (collection && !original.collectionMethods?.includes(collection))
      throw Error("Check the available collection methods.");
    const external=collection && collection!=="cash";
    const reference=f.reference?.trim()??"";
    if (external && (!f.externalConfirmed || !/^[^\u0000-\u001f\u007f]{3,80}$/.test(reference)))
      throw Error("Confirm the external payment and enter its reference.");
    return {...exchange,action,pin,reason,difference:value,
      ...(payout && {refundMethod:payout}),
      ...(collection && {collectionMethod:collection}),
      ...(external && {reference,externalConfirmed:true})};
  }
  if (f.refundMethod && !original.refundMethods?.includes(f.refundMethod))
    throw Error("Choose an available refund method.");
  const returns = chosen.map(({item,pick}) => {
    const units = selectedReturn(item,pick);
    if (!units) throw Error("Check the return quantity, unit and selected serials.");
    return {saleItemId:item.saleItemId, ...units};
  });
  return { ...base, ...options, ...(f.refundMethod && {refundMethod:f.refundMethod}), action, ...returns[0]!, ...(returns.length > 1 && {additional:returns.slice(1)}) };
}
