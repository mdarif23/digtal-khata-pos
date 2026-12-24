import {
  returnCategories, returnDispositions,
  type CollectionMethod, type ExchangePreview, type Original, type RefundMethod,
  type ReturnCategory, type ReturnDisposition, type TradeForm,
} from "@ezpos/pos-core";

const input = "mt-1 block w-full rounded-md border bg-background px-3 py-2";
const reasons: Record<ReturnCategory, string> = {
  customer_request: "Customer request", wrong_item: "Wrong item",
  damaged: "Damaged", quality_issue: "Quality issue", other: "Other",
};
const destinations: Record<ReturnDisposition, string> = {
  restock: "Restock", inspection: "Inspection", damaged: "Damaged stock",
};
const refunds: Record<RefundMethod, string> = {
  original_tenders: "Original tenders", original_payment: "Original payment",
  cash: "Cash", store_credit: "Store credit",
};
const collections: Record<CollectionMethod, string> = {
  cash: "Cash", card: "External card", bangla_qr: "External Bangla QR",
};

export function reviewMessage(original: Original, action: TradeForm["action"]) {
  switch (original.review) {
    case "delivery": {
      const state = original.fulfillmentStatus?.replace(/_/g," ") || "unknown";
      const fee = original.deliveryFee != null ? original.deliveryFee.toFixed(2) : "unknown";
      return `Delivery · ${state} · Fee ${fee}. Ask a manager to check fulfillment, stock and fees in the web POS before reversing this sale.`;
    }
    case "allocation":
      return "Ask a manager to reconcile the previous exchange credit and payments in the web POS before issuing a refund.";
    case "tender":
      return "Ask a manager to check the original tenders in the web POS before returning money.";
  }
  if (original.review || (action === "void" && !original.canVoid))
    return "Ask a manager to review this sale and its payment history in the web POS.";
  if (action === "return" && !original.refundMethods?.length)
    return "Ask a manager to check the refund destination in the web POS.";
  return "";
}

export function exchangeRefunds(original: Original) {
  return original.refundMethods?.filter(method => method === "cash" || method === "original_payment") ?? [];
}

type Controls = {
  form: TradeForm;
  patch: (change: Partial<TradeForm>) => void;
};

export function StockRouting({form,patch}: Controls) {
  const damaged = form.category === "damaged";
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>
          Reason category
          <select className={input} value={form.category} onChange={e => {
            const category = e.target.value as ReturnCategory;
            patch({category, ...(category === "damaged" && {disposition:"damaged"})});
          }}>
            {returnCategories.map(key => <option key={key} value={key}>{reasons[key]}</option>)}
          </select>
        </label>
        <label>
          Stock disposition
          <select className={input} value={form.disposition}
            onChange={e => patch({disposition:e.target.value as ReturnDisposition})}>
            {returnDispositions.map(key =>
              <option key={key} value={key} disabled={damaged && key === "restock"}>{destinations[key]}</option>)}
          </select>
        </label>
      </div>
      <p className="text-muted-foreground">
        {form.disposition === "restock"
          ? "Only resalable goods may go back into stock."
          : "All selected goods will stay out of sellable stock."}
      </p>
    </>
  );
}

export function RefundDestination({form,patch,methods}: Controls & {methods: RefundMethod[]}) {
  return (
    <label>
      Refund destination
      <select className={input} value={form.refundMethod}
        onChange={e => patch({refundMethod:e.target.value as RefundMethod})}>
        {methods.map(key => <option key={key} value={key}>{refunds[key]}</option>)}
      </select>
    </label>
  );
}

export function ExchangeSettlement({form,patch,original,preview}: Controls & {
  original: Original;
  preview: ExchangePreview;
}) {
  const {difference,returnTotal,replacementTotal} = preview;
  const external = form.collectionMethod === "card" || form.collectionMethod === "bangla_qr";
  return (
    <>
      <section aria-label="Exchange totals" className="grid gap-1 rounded-lg border bg-muted/40 p-3">
        <p>Return value {returnTotal.toFixed(2)}</p>
        <p>Replacement total {replacementTotal.toFixed(2)}</p>
        <strong>{difference > 0 ? "Collect " + difference.toFixed(2)
          : difference < 0 ? "Refund " + (-difference).toFixed(2) : "Even exchange"}</strong>
      </section>
      {difference < 0 && <RefundDestination form={form} patch={patch} methods={exchangeRefunds(original)}/>}
      {difference > 0 && (
        <label>
          Collection method
          <select className={input} value={form.collectionMethod}
            onChange={e => patch({collectionMethod:e.target.value as CollectionMethod,reference:"",externalConfirmed:false})}>
            {original.collectionMethods?.map(key => <option key={key} value={key}>{collections[key]}</option>)}
          </select>
        </label>
      )}
      {difference > 0 && external && (
        <>
          <p>Verify the payment with the provider first. This register only records the payment.</p>
          <label>
            Payment reference
            <input className={input} autoComplete="off" maxLength={80} value={form.reference ?? ""}
              onChange={e => patch({reference:e.target.value,externalConfirmed:false})}/>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={!!form.externalConfirmed}
              onChange={e => patch({externalConfirmed:e.target.checked})}/>
            I confirmed receipt of {difference.toFixed(2)} with the provider.
          </label>
        </>
      )}
    </>
  );
}
