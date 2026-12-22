import { useState } from "react";
import { editBasket, reviewBasket, type BasketDiscount, type BasketPricing, type DiscountDraft } from "@ezpos/pos-core";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { applyBasketLines, useCartStore } from "../../stores/useCartStore";

function Discount({label, draft, change}:{
  label:string; draft:DiscountDraft; change:(d:DiscountDraft)=>void;
}) {
  return <div className="flex items-end gap-2">
    <label className="flex-1">{label}
      <input className="mt-1 block w-full rounded border p-2" inputMode="decimal" placeholder="0"
        value={draft.value} onChange={e=>change({...draft,value:e.target.value})}/>
    </label>
    <select className="rounded border p-2" aria-label={label+" type"} value={draft.type}
      onChange={e=>change({...draft,type:e.target.value as DiscountDraft["type"]})}>
      <option value="percentage">%</option><option value="fixed">Fixed</option>
    </select>
  </div>;
}

export function WindowsBasketEditor({blocked,allowed,discount,coupon,apply}:{
  blocked:boolean; allowed:boolean; discount?:BasketDiscount|null|undefined;
  coupon?:string|null|undefined; apply:(p:BasketPricing)=>void;
}) {
  const cart = useCartStore(s=>s.cart);
  const [original,start] = useState<typeof cart>();
  const [draft,set] = useState(()=>editBasket([]));
  const [error,fail] = useState("");
  const change = (index:number, patch:Partial<typeof draft.lines[number]>) =>
    set({...draft,lines:draft.lines.map((line,i)=>i===index?{...line,...patch}:line)});

  function save() {
    if (blocked || !original || original!==useCartStore.getState().cart)
      return fail("Basket changed. Reopen the editor.");
    try {
      const {lines,pricing} = reviewBasket(draft,allowed,original.map(r=>!!window.ezposDesktop?.advanced &&
        r.variants[0]?.soldByWeight===true && !r.uomConversionId && !r.batchId && !r.serialNumbers?.length));
      applyBasketLines(original, lines);
      apply(pricing);
      start(undefined);
    } catch (e) { fail(e instanceof Error ? e.message : "Check the basket."); }
  }
  return <>
    <Button type="button" size="sm" variant="outline" disabled={blocked}
      onClick={()=>{start(cart);set(editBasket(cart,discount,coupon));fail("");}}>Edit basket</Button>
    <Dialog open={!!original} onOpenChange={v=>{if(!v) start(undefined);}}>
      <DialogContent className="max-h-[90vh] overflow-auto text-sm">
        <DialogTitle>Edit basket</DialogTitle>
        <DialogDescription>Review the updated server price before payment. Edit tracked quantities in the stock picker.</DialogDescription>
        {original?.map((row,i)=>{
          const line = draft.lines[i]!;
          return <div key={i} className="space-y-2 rounded border p-3">
            <div className="flex items-center justify-between gap-2">
              <strong>{row.name} · {row.variants[0]?.sku} {row.unitAbbreviation}</strong>
              <Button type="button" variant="outline" size="sm" onClick={()=>change(i,{remove:!line.remove})}>
                {line.remove?"Undo removal":"Remove"}
              </Button>
            </div>
            {!line.remove && <>
              <label>Quantity
                <input className="ml-2 w-24 rounded border p-2" inputMode={row.variants[0]?.soldByWeight?"decimal":"numeric"} value={line.quantity}
                  disabled={!!(row.serialNumbers?.length || row.batchId || row.trackingType==="serial" || row.trackingType==="batch")}
                  onChange={e=>change(i,{quantity:e.target.value})}/>
              </label>
              {allowed && <Discount label="Line discount" draft={line.reduction} change={reduction=>change(i,{reduction})}/>}
            </>}
          </div>;
        })}
        {allowed && <Discount label="Basket discount" draft={draft.reduction} change={reduction=>set({...draft,reduction})}/>}
        <label>Coupon code
          <input className="mt-1 block w-full rounded border p-2" maxLength={60} value={draft.coupon}
            onChange={e=>set({...draft,coupon:e.target.value})}/>
        </label>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={()=>start(undefined)}>Cancel</Button>
          <Button type="button" disabled={blocked} onClick={save}>Apply basket edits</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
