export type BasketDiscount = {type:"percentage"|"fixed"; value:number};
export type BasketPricing = {discount?:BasketDiscount;couponCode?:string};
export type InstalledExtras = {
  delivery?: {zoneId:number;quotedFee:number;name:string;phone:string;address:string;instructions?:string|undefined};
  charges?: {label:string;amount:number}[];
};
export type TradeLine = {
  trackedPackSize?: number;
  batchId?: number;
  serialNumbers?: string[];
  priceOverride?: {unitPrice:number;reason:string};
  discount?: BasketDiscount;
  variantId: number;
  quantity: number;
  uomConversionId: number | null;
};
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
export type TradeRights = Record<Tender | Reversal | "split", boolean> & {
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
  | (BasketPricing & InstalledExtras & {
      action: Tender;
      points?: number;
      total: number;
      cash: number;
      items: TradeLine[];
      customerId: number | null;
    })
  | ({ saleId: number; invoice: string; pin: string; reason: string } & (
      | (Restock & { action: "return"; additional?: Restock[] })
      | {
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
export type TradeReceipt = {
  key: string;
  action: Tender | Reversal | "cancelled";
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
    key: string;
    action: TradeWrite["action"];
    shiftId: number;
    total?: number;
    cash?: number;
    points?: number;
    saleId?: number;
    invoice?: string;
    difference?: number;
  };
  last?: TradeReceipt;
};
export const usedBasket = (r: TradeReceipt) =>
  r.status === "completed" &&
  ["due", "card", "bangla_qr", "exchange", "store_credit", "loyalty_points"].includes(r.action);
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
        cmd.cash >= cmd.total ||
        !cmd.items.length ||
        (["due", "store_credit", "loyalty_points"].includes(action) && !id(cmd.customerId)) ||
        (action === "loyalty_points" && (!money(cmd.points) || cmd.points <= 0))
      )
        throw invalid();
      if (action === "loyalty_points" && cmd.points) pending.points = cmd.points;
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
      if (cmd.action === "exchange") pending.difference = cmd.difference;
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
      if (p.saleId && (r.saleId !== p.saleId || r.invoice !== p.invoice))
        throw invalid();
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
        r.action === "return" &&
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
          !money(r.electronic) ||
          cents(r.refundTotal) !==
            cents(r.cashOut) +
              cents(r.receivableReduction) +
              cents(r.electronic))
      )
        throw invalid();
      if (
        r.action === "exchange" &&
        (!id(r.refundId) ||
          !id(r.replacementId) ||
          !r.replacement ||
          p.difference !== r.difference)
      )
        throw invalid();
      if (r.action === "void" && !money(r.cashOut)) throw invalid();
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
export type TradeForm = Selection & {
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
  return (["due", "store_credit", "loyalty_points", "card", "bangla_qr", "exchange"] as const)
    .filter(action => {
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

export function tradeCommand(
  f: TradeForm,
  basket: Basket,
  original?: Original,
  program?: Redemption | null,
): TradeWrite {
  const { action, pin, reason, line } = f;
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
  if (!original || !/^\d{4,8}$/.test(pin) || reason.trim().length < 3)
    throw Error("Enter the manager PIN and a reason.");
  const { saleId, invoice } = original;
  const base = { saleId, invoice, shiftId, pin, reason };
  if (action === "void") return { ...base, action };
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
    return {
      ...base,
      action,
      saleItemId,
      ...(chosen.length > 1 && {additional:chosen.slice(1).map(({item}) => item.saleItemId)}),
      replacements: items,
      ...(charges?.length && {charges}),
      ...(partial.length > 0 && {partial}),
      ...((adjustedBasket(basket) || reviewed) && {
        reviewedTotal: basket.total, customerId: basket.customerId,
        ...(basket.discount && {discount:basket.discount}),
        ...(basket.couponCode && {couponCode:basket.couponCode}),
      }),
      difference: value,
    };
  }
  const returns = chosen.map(({item,pick}) => {
    const units = selectedReturn(item,pick);
    if (!units) throw Error("Check the return quantity, unit and selected serials.");
    return {saleItemId:item.saleItemId, ...units};
  });
  return { ...base, action, ...returns[0]!, ...(returns.length > 1 && {additional:returns.slice(1)}) };
}
