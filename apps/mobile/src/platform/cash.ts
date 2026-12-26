import type { DeviceSnapshot } from "@ezpos/pos-core";
import type { Database } from "./counts";

export type Unit = { id: number | null; label: string; factor: number };
export type Variant = {
  scan?:{unitId:number|null;factor:number;quantity:number;weighted:boolean};
  soldByWeight?:boolean;
  tracking?: "none" | "batch" | "serial";
  id: number;
  name: string;
  sku: string | null;
  barcode: string | null;
  unit: string;
  price: number;
  onHand?: number | null;
  packs: Unit[];
};
export type Customer = { id: number; name: string; suffix: string | null };
export type CustomerDetails = {
  suggestedBundles?:{id:number;name:string;matches:string[]}[];
  history?: import("@ezpos/pos-core").CustomerHistory;
  points: number | null;
  storeCredit: number | null;
  credit: { outstanding:number; available:number|null; creditLimit:number|null } | null;
  products: { variantId:number; name:string; sku:string|null; purchases:number }[] | null;
};
export type Row = {
  soldByWeight?:boolean;
  priceOverride?:{unitPrice:number;reason:string};
  discount?: import("@ezpos/pos-core").BasketDiscount;
  batchId?:number;
  batchScan?:string;
  batch?:string;
  serialNumbers?:string[];
  variantId: number;
  name: string;
  unit: Unit;
  quantity: number;
};
export type TrackingChoice={expiringSoon?:boolean;batchScan?:string;id:number;code:string;batchId:number;batch:string;expiry:string|null;available:number};
export function hasTracking(r:Row) { return !!(r.batchId || r.serialNumbers?.length); }
export function trackingLabel(r:Row) {
  return r.serialNumbers?.join(", ") ?? (r.batchId ? (r.batch+" · #"+r.batchId) : "");
}
export function trackedRow(v:Variant,serials:string[],lot?:TrackingChoice,quantity=1,pack?:Unit):Row {
  const unit=pack??{id:null,label:v.unit,factor:1};
  if(!Number.isSafeInteger(unit.factor) || unit.factor<1 || (unit.id===null ? unit.factor!==1 :
      !v.packs.some(p=>p.id===unit.id && p.factor===unit.factor)))
    throw Error("Check the current package size.");
  const item={variantId:v.id,name:v.name+" · "+(v.sku || "#"+v.id),unit};
  if (v.tracking==="batch" && lot && !serials.length && Number.isInteger(quantity) &&
      quantity>0 && quantity<=99999 && quantity*unit.factor<=lot.available)
    return {...item,batchId:lot.batchId,batch:lot.batch,quantity,...(lot.batchScan && {batchScan:lot.batchScan})};
  if (v.tracking==="serial" && !lot && serials.length>0 && serials.length<=100 && serials.length%unit.factor===0 &&
      serials.every(n=>n.trim()) && new Set(serials).size===serials.length)
    return {...item,serialNumbers:[...serials],quantity:serials.length/unit.factor};
  throw Error("Check the batch quantity or selected serial numbers.");
}
export type DeliveryZone = {id:number;name:string;storefrontName:string;rate:number;freeThreshold:number|null};
export type ExtraCharges = {label:string;amount:number}[];
export type SaleExtras = {
  charges?:ExtraCharges;
  delivery?:{zoneId:number;name:string;phone:string;address:string;instructions:string};
};
type Fees = {charges?:ExtraCharges;deliveryFee?:number};
export type Quote = Fees & {
  reviewRequired?: boolean;
  key: string;
  value: string;
  signature: string;
  total: number;
  subtotal?: number;
  discount?: number;
  itemDiscount?: number;
  cartDiscount?: number;
  coupon?: { code:string;discountAmount:number };
  promotions?: {id:number;name:string;amount:number}[];
  nearMisses?: {name:string;reason:string}[];
  vat: number;
};
export type Receipt = Fees & {
  key: string;
  invoice: string;
  business: string;
  currency: string;
  date: string;
  total: number;
  change: number;
  cash: number;
  discount: number;
  vat: number;
  items: {
    name: string;
    variant: string | null;
    quantity: number;
    unit: string;
    total: number;
  }[];
};
export type Shift = {
  id: number;
  blindCount?: boolean;
  closeWindow?: string;
  registerName: string;
  openingCash: number;
  expectedCash: number | null;
  countedCash: number | null;
  difference: number | null;
};
export type Status = {
  hardware?: { drawer: boolean; receipt: boolean; label: boolean };
  denominationCounts?: boolean;
  denominationValues?: number[];
  blockers?: {offline: number; payments: number};
  quickKeys?:boolean;
  advanced?:boolean;
  priceOverride?:boolean;
  delivery?:boolean;
  pricing?:boolean;
  manualDiscount?:boolean;
  customerLookup?:boolean;
  tracking?:boolean;
  baskets?: boolean;
  deskTools?:boolean;
  officeTools?:boolean;
  stockTools?:boolean;
  trade?: boolean;
  registerOperations?: boolean;
  offline?: boolean;
  scanner?: boolean;
  handoff?: boolean;
  shift: Shift | null;
  drawers: { id: number; name: string }[];
};
export type Pending = Fees & {
  key: string;
  value: string;
  signature: string;
  cash: number;
  total: number;
};

export function receiptText(r: Receipt, bn: boolean) {
  const fmt = (x: number) => Number(x).toFixed(2);
  const line = (value: string | null | undefined) =>
    (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ");
  return [
    line(r.business) || "ezPos",
    line(r.invoice),
    new Date(r.date).toLocaleString(),
    ...r.items.map((i) =>
      [line(i.name), line(i.variant), line(String(i.quantity)), line(i.unit), "·", fmt(i.total)]
        .filter(Boolean)
        .join(" "),
    ),
    (bn ? "ছাড়" : "Discount") + "  " + fmt(r.discount),
    (bn ? "ভ্যাট" : "VAT") + "  " + fmt(r.vat),
    ...(r.charges ?? []).map(c=>line(c.label)+"  "+fmt(c.amount)),
    ...(r.deliveryFee == null ? [] : [(bn ? "ডেলিভারি" : "Delivery")+"  "+fmt(r.deliveryFee)]),
    (bn ? "মোট" : "Total") + "  " + (r.currency ? line(r.currency) + " " : "") + fmt(r.total),
    (bn ? "নগদ" : "Cash") + "  " + fmt(r.cash),
    (bn ? "ফেরত" : "Change") + "  " + fmt(r.change),
    bn ? "ধন্যবাদ" : "Thank you",
  ].join("\n");
}

// Only confirmed receipts from the current register journal can be copied.
// An Android print dialog gives no proof of output. Never resubmit on failure.
export async function printCashCopy(
  shown: Receipt, recent: () => Receipt[], bn: boolean,
  openDialog: (options: { html: string }) => Promise<void>,
) {
  const saved = recent().find(r => r.key === shown.key);
  if (saved && (!saved.currency || !saved.items?.length || !saved.invoice)) {
    throw Error(bn ? "রসিদ অসম্পূর্ণ। মূল চালান যাচাই করুন।" : "Incomplete receipt. Check the original invoice.");
  }
  if (!saved?.key || saved.invoice !== shown.invoice || receiptText(saved, bn) !== receiptText(shown, bn)) {
    throw Error(bn ? "সাম্প্রতিক রসিদ থেকে আবার খুলুন।" : "Reopen the saved receipt from recent cash receipts.");
  }
  const body = receiptText(saved, bn).replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
  const html = `<!doctype html><html lang="${bn ? "bn" : "en"}"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>@page{margin:0}body{box-sizing:border-box;width:100%;max-width:80mm;margin:0;padding:3mm 4mm;
      font:13px/1.45 sans-serif;color:#000;overflow-wrap:anywhere}main{white-space:pre-wrap}</style>
    </head><body><strong>${bn ? "নগদ রসিদের কপি" : "CASH RECEIPT COPY"}</strong><main>${body}</main></body></html>`;
  try {
    await openDialog({ html });
  } catch {
    throw Error(bn ? "প্রিন্ট নিশ্চিত হয়নি। আবার প্রিন্টের আগে কাগজ ও কিউ দেখুন।" :
      "Printing unconfirmed. Check the paper and print queue before requesting another copy.");
  }
}

export function basketQuantity(input: string, weighted=false) {
  const digits = input.replace(/[০-৯]/g, (c) => String(c.charCodeAt(0) - 0x09e6));
  if(weighted) return /^\d{1,5}(\.\d{1,3})?$/.test(digits) && Number(digits)>0 && Number(digits)<=99999 ? Number(digits) : null;
  return /^[1-9]\d{0,4}$/.test(digits) ? Number(digits) : null;
}

// A resolved scan has exactly one permitted variant, selling unit and quantity.
// Keep the choice explicit so a double camera event cannot double the basket.
export function scannedUnit(v:Variant): Unit | null {
  const hit=v.scan;
  if(!hit || !Number.isSafeInteger(hit.factor) || hit.factor<1) return null;
  const unit=hit.unitId===null?{id:null,label:v.unit,factor:1}:v.packs.find(p=>p.id===hit.unitId);
  if(!unit || hit.factor!==unit.factor) return null;
  if(hit.weighted ? (!v.soldByWeight || hit.unitId!==null || v.tracking!=="none" ||
      basketQuantity(String(hit.quantity),true)===null) : hit.quantity!==1) return null;
  return unit;
}

export function addScanned(rows:Row[],v:Variant) {
  const unit=scannedUnit(v);
  if(!unit || !v.scan || v.tracking!=="none" || !canAdd(rows,v.id,unit.id) ||
     rows.some(r=>r.variantId===v.id && (hasTracking(r) ||
       (r.unit.id===unit.id && (r.unit.factor!==unit.factor || !!r.soldByWeight!==!!(v.soldByWeight && !unit.id))))))
    throw Error("Review the scanned product and selling unit.");
  const row=rows.find(r=>r.variantId===v.id && r.unit.id===unit.id);
  const quantity=Math.round(((row?.quantity??0)+v.scan.quantity)*1000)/1000;
  if(quantity>99999) throw Error("Check the scanned quantity.");
  return row?rows.map(r=>r===row?{...row,quantity}:r):
    [...rows,{variantId:v.id,name:v.name+" · "+(v.sku || "#"+v.id),unit,quantity,
      ...(v.soldByWeight && unit.id===null && {soldByWeight:true})}];
}

export function canAdd(rows: Row[], variantId: number, unitId: number | null) {
  const row = rows.find((r) => r.variantId === variantId && r.unit.id === unitId);
  return row ? row.quantity < 99999 : rows.length < 100;
}

export function adjust(
  rows: Row[],
  item: Omit<Row, "quantity">,
  delta: number,
) {
  const match = (r: Row) =>
    r.variantId === item.variantId && r.unit.id === item.unit.id;
  if (item.serialNumbers || rows.some(r=>match(r) && !!r.serialNumbers)) return rows;
  if (!Number.isInteger(delta) || delta > 99999) return rows;
  if (!rows.some(match))
    return delta > 0 && rows.length < 100 ? [...rows, { ...item, quantity: delta }] : rows;
  return rows
    .map((r) =>
      match(r) ? { ...r, quantity: Math.min(99999, Math.round((r.quantity + delta)*1000)/1000) } : r,
    )
    .filter((r) => r.quantity > 0);
}
// A purchase suggestion adds one current base unit. Tracked stock must
// go through the live picker and cannot inherit an earlier sale's lot.
export function repeatItem(rows: Row[], expected: number, product: Variant) {
  if (product.id !== expected || product.tracking !== "none" ||
      rows.some(row=>row.variantId===expected && hasTracking(row)) ||
      !canAdd(rows,expected,null)) return null;
  return adjust(rows,{
    variantId: product.id,
    ...(product.soldByWeight && {soldByWeight:true}),
    name: product.name + " · " + (product.sku || "#" + product.id),
    unit: {id:null,label:product.unit,factor:1},
  },1);
}

// Bundle quantities are expressed in base units. Top up only what is missing
// and never mutate the original basket when a later component is invalid.
export function completeBundle(rows:Row[], offer:import("@ezpos/pos-core").BundleOffer) {
  let next=rows;
  for (const component of offer.components) {
    const matching=next.filter(row=>row.variantId===component.variantId);
    const count=matching.reduce((sum,row)=>sum+row.quantity*row.unit.factor,0);
    const missing=component.quantity-count;
    if (matching.some(hasTracking)) throw Error("Review bundle units.");
    if (missing<=0) continue;
    const base=matching.find(r=>r.unit.id===null);
    // A partial weight can complete an offer without rounding up to a whole unit.
    if (!Number.isSafeInteger(missing)) {
      const quantity=Math.round(((base?.quantity ?? 0)+missing)*1000)/1000;
      if(!base?.soldByWeight || quantity>99999 ||
         Math.abs(quantity-base.quantity-missing)>1e-9) throw Error("Review bundle units.");
      next=next.map(row=>row===base ? {...row,quantity} : row);
      continue;
    }
    if ((!base && next.length>=100) || (base?.quantity ?? 0)+missing>99999)
      throw Error("Check basket limits before adding the bundle.");
    next=adjust(next,{
      variantId:component.variantId, name:(component.productName ?? offer.name)+" · "+(component.sku || "#"+component.variantId),
      unit:{id:null,label:component.unit,factor:1},
    },missing);
  }
  return next;
}

export function amount(text: string) {
  if (!/^\d{1,8}(\.\d{0,2})?$/.test(text)) throw Error("Enter a valid amount.");
  return Number(text);
}

export function cashScope(origin: string, s: DeviceSnapshot) {
  if (!s.terminalId || !origin || !s.destination || s.platform !== "android")
    throw Error("Verify your assigned register.");
  return JSON.stringify([
    origin,
    s.destination,
    s.installationId,
    s.businessId,
    s.locationId,
    s.terminalId,
    s.userId,
  ]);
}

// One unresolved online tender per installation. No offline creation or
// background retries. One SQLite statement replaces a pending proof with the
// authoritative receipt, even when the caller retried a previous connection.
export function journal(db: Database, scope: string) {
  db.execSync(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS mobile_cash(
      op TEXT PRIMARY KEY,scope TEXT NOT NULL, pending INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS one_mobile_tender ON mobile_cash(pending) WHERE pending=1;`);
  function state() {
    const [row] = db.getAllSync<{ body: string; scope: string }>(
      "SELECT body,scope FROM mobile_cash WHERE pending=1",
    );
    if (row && row.scope !== scope)
      throw Error(
        "An unresolved payment belongs to another cashier or register. Return to the original account.",
      );
    return row ? (JSON.parse(row.body) as Pending) : null;
  }
  return {
    state,
    recent() {
      return db.getAllSync<{ body: string }>(
        "SELECT body FROM mobile_cash WHERE pending=0 AND scope=? ORDER BY rowid DESC LIMIT 20",
        scope,
      ).map((row) => JSON.parse(row.body) as Receipt);
    },
    last() {
      const [r] = db.getAllSync<{ body: string }>(
        "SELECT body FROM mobile_cash WHERE pending=0 AND scope=? ORDER BY rowid DESC LIMIT 1",
        scope,
      );
      return r ? (JSON.parse(r.body) as Receipt) : null;
    },
    freeze(q: Quote, cash: number) {
      if (
        !Number.isFinite(cash) ||
        cash < q.total ||
        !Number.isSafeInteger(Math.round(cash * 100)) ||
        Math.round(cash * 100) / 100 !== cash
      )
        throw Error("Check cash received.");
      const record = {
        key: q.key,
        value: q.value,
        signature: q.signature,
        cash,
        total: q.total,
        ...(q.deliveryFee != null && {deliveryFee:q.deliveryFee}),
        ...(q.charges?.length && {charges:q.charges}),
      };
      db.runSync(
        "INSERT INTO mobile_cash(op,scope,pending,body) VALUES(?,?,1,?)",
        q.key,
        scope,
        JSON.stringify(record),
      );
      return record;
    },
    reject(key: string) {
      db.runSync(
        "DELETE FROM mobile_cash WHERE op=? AND scope=? AND pending=1",
        key,
        scope,
      );
    },
    confirm(receipt: Receipt) {
      const p = state();
      if (
        !p ||
        receipt.key !== p.key ||
        !receipt.invoice ||
        receipt.cash !== p.cash ||
        receipt.total !== p.total ||
        receipt.deliveryFee !== p.deliveryFee ||
        (receipt.charges?.length ?? 0) !== (p.charges?.length ?? 0) ||
        p.charges?.some((c,i)=>c.label!==receipt.charges?.[i]?.label || c.amount!==receipt.charges[i]?.amount) ||
        Math.round(receipt.change * 100) !==
          Math.round(p.cash * 100) - Math.round(p.total * 100) ||
        !receipt.items?.length
      )
        throw Error("Check the original receipt before taking more money.");
      db.runSync(
        "UPDATE mobile_cash SET pending=0,body=? WHERE op=? AND scope=? AND pending=1",
        JSON.stringify(receipt),
        p.key,
        scope,
      );
    },
  };
}
