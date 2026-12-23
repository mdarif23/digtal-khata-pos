import type { BranchQuoteDetail, CounterReceiptDetail } from "./baskets.js";

export const refundFilters = ["all", "completed", "partial", "refunded"] as const;
export type ReceiptSearch = {
  search:string;
  from:string;
  to:string;
  refund:typeof refundFilters[number];
};
export const blankReceiptSearch:ReceiptSearch = {search:"",from:"",to:"",refund:"all"};

// Paging uses the last submitted filters, even while editing a new query.
export function receiptQuery(query:ReceiptSearch,before?:number) {
  const {from,to,refund}=query;
  for(const day of [from,to]) {
    if(!day) continue;
    const valid=/^[1-9]\d{3}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day));
    if(!valid || new Date(day).toISOString().slice(0,10)!==day)
      throw Error("Check dates. Use YYYY-MM-DD.");
  }
  if(from && to && from>to) throw Error("Start date must be on or before end date.");
  return {action:"receipts",search:query.search.trim(),before,...(from && {from}),...(to && {to}),
    ...(refund!=="all" && {refund})};
}

function clean(value:string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g," ").trim();
}

// Use only the scoped detail response. Never include account contacts, pricing
// reasons, approval tokens, internal identifiers or payment references.
export function counterDocument(doc:BranchQuoteDetail|CounterReceiptDetail) {
  const amount=(n:number)=>n.toFixed(2);
  const rows=[clean(doc.business||"ezPos")];
  if("invoice" in doc) {
    rows.push("RECEIPT COPY · "+clean(doc.invoice),clean(doc.status)+" · "+new Date(doc.date).toISOString());
    for(const i of doc.items) {
      rows.push(clean(i.name)+(i.variant?" · "+clean(i.variant):""),
        i.quantity+" "+clean(i.unit)+(i.unitPrice!=null?" × "+amount(i.unitPrice):"")+" = "+amount(i.total));
      if(i.serials.length) rows.push("Serials · "+i.serials.map(clean).join(", "));
    }
  } else {
    rows.push("QUOTATION · "+clean(doc.number),clean(doc.status),"This is not a payment receipt.");
    if(doc.validUntil) rows.push("Valid until "+clean(doc.validUntil).slice(0,10));
    for(const i of doc.items) rows.push(clean(i.name),i.quantity+" × "+amount(i.price)+" = "+amount(i.total));
  }
  rows.push("Discount "+amount(doc.discount),"VAT "+amount(doc.vat));
  const fees="invoice" in doc?doc.chargeLines:doc.charges;
  for(const fee of fees??[]) rows.push(clean(fee.label)+" "+amount(fee.amount));
  if(!fees?.length && "invoice" in doc && doc.charges) rows.push("Charges "+amount(doc.charges));
  if(doc.deliveryFee!=null) rows.push("Delivery "+amount(doc.deliveryFee));
  rows.push("Total "+clean(doc.currency||"BDT")+" "+amount(doc.total));
  if("invoice" in doc){
    for(const p of doc.payments) rows.push(clean(p.method).replaceAll("_"," ")+" "+amount(p.amount));
    rows.push("Change "+amount(doc.change),"Due "+amount(doc.due));
    if(doc.refunded) rows.push("Refunded "+amount(doc.refunded));
  }else if(doc.notes) rows.push("Terms · "+clean(doc.notes));
  return rows.join("\n");
}

export function documentHtml(text:string) {
  const escaped=text.replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{margin:6mm;white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.55 sans-serif}</style></head><body>${escaped}</body></html>`;
}

// Recheck permission and branch on every output. Never publish a document
// that changed after the cashier opened it, even when its total is unchanged.
export async function currentDocument(
  request:<T>(body:Record<string,unknown>)=>Promise<T>,doc:BranchQuoteDetail|CounterReceiptDetail,
) {
  const fresh=await request<BranchQuoteDetail|CounterReceiptDetail>({
    action:"invoice" in doc?"receipt":"detail",id:doc.id,
  });
  const text=counterDocument(fresh);
  if(fresh.id!==doc.id || text!==counterDocument(doc) ||
      ("version" in doc && (!("version" in fresh) || fresh.version!==doc.version)))
    throw Error("Document changed. Reopen it before printing or sharing.");
  return text;
}
