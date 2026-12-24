import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useSellUnits } from "@/features/pos/public/sell-units";
import type { QuoteTotals } from "@/features/pos/public/quote-totals";
import { formatCurrency } from "@/lib/format";
import { extractApiError } from "./RuleDialog";

type Option = { id: number; label: string };
type CartLine = { key: number; variantId: number; quantity: string; uomConversionId: number | null };
type Preview = QuoteTotals & { profitability: {
  netRevenue: number; estimatedCost: number | null; grossProfit: number | null; grossMargin: number | null; contribution: number | null;
} };

const emptyLine = (key: number): CartLine => ({ key, variantId: 0, quantity: "1", uomConversionId: null });

function PreviewLine({ line, variants, update, remove }: {
  line: CartLine; variants: Option[]; update: (line: CartLine) => void; remove?: (() => void) | undefined;
}) {
  const units = useSellUnits(line.variantId || null);
  return <div className="grid items-end gap-2 sm:grid-cols-[2fr_1fr_1fr_auto]">
    <label className="grid gap-1 text-sm">Variant
      <select required className="h-9 min-w-0 rounded-md border bg-background px-2" value={line.variantId || ""}
        onChange={(event) => update({ ...line, variantId: Number(event.target.value), uomConversionId: null })}>
        <option value="">Choose a variant</option>
        {variants.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
    <label className="grid gap-1 text-sm">Sell unit
      <select className="h-9 min-w-0 rounded-md border bg-background px-2" value={line.uomConversionId ?? ""}
        onChange={(event) => update({ ...line, uomConversionId: Number(event.target.value) || null })}>
        <option value="">Base unit</option>
        {units.data?.units.filter((unit) => unit.uomConversionId != null).map((unit) => (
          <option key={unit.uomConversionId} value={unit.uomConversionId!}>{unit.unitAbbreviation || unit.unitName}</option>
        ))}
      </select>
    </label>
    <label className="grid gap-1 text-sm">Quantity
      <Input required type="number" min={0.001} max={10000} step={0.001} value={line.quantity}
        onChange={(event) => update({ ...line, quantity: event.target.value })} />
    </label>
    {remove && <Button type="button" variant="outline" onClick={remove}>Remove</Button>}
  </div>;
}

export function PromotionProfitabilityDialog({ variants }: { variants: Option[] }) {
  const [lines, setLines] = useState([emptyLine(0)]);
  const preview = useMutation({
    mutationFn: async (payload: object) => (await api.post<{ data: Preview }>("/promotions/profitability-preview", payload)).data.data,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const fixed = String(form.get("fixed") ?? "");
    const fee = String(form.get("fee") ?? "");
    const couponCode = String(form.get("coupon") ?? "").trim();
    preview.mutate({
      items: lines.map(({ variantId, quantity, uomConversionId }) => ({ variantId, quantity: Number(quantity), uomConversionId })),
      couponCode: couponCode || null,
      ...(fixed !== "" && fee !== "" ? { sellingCosts: { fixedTotal: Number(fixed), feePercent: Number(fee) } } : {}),
    });
  }
  const result = preview.data;
  return <Dialog onOpenChange={(open) => { if (!open) { preview.reset(); setLines([emptyLine(0)]); } }}>
    <DialogTrigger render={<Button variant="outline" />}>Preview profitability</DialogTrigger>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Promotion profitability</DialogTitle>
        <DialogDescription>Test a walk-in cart at the active location with its saved, active promotions. Include reward items to capture their inventory cost.</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} onChange={() => preview.reset()} className="space-y-3">
        {lines.map((line) => <PreviewLine key={line.key} line={line} variants={variants}
          update={(updated) => setLines((current) => current.map((row) => row.key === updated.key ? updated : row))}
          remove={lines.length > 1 ? () => {
            setLines((current) => current.filter((row) => row.key !== line.key));
            preview.reset();
          } : undefined} />)}
        <Button type="button" variant="outline" disabled={lines.length >= 20} onClick={() => {
          setLines((current) => [...current, emptyLine(current.at(-1)!.key + 1)]);
          preview.reset();
        }}>Add item</Button>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="grid gap-1 text-sm">Coupon code<Input name="coupon" maxLength={60} /></label>
          <label className="grid gap-1 text-sm">Fixed selling costs<Input name="fixed" type="number" min={0} step={0.01} /></label>
          <label className="grid gap-1 text-sm">Selling fee on net revenue (%)<Input name="fee" type="number" min={0} max={99.99} step={0.01} /></label>
        </div>
        <Button type="submit" disabled={preview.isPending}>{preview.isPending ? "Calculating…" : "Calculate preview"}</Button>
      </form>
      {preview.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(preview.error, "Could not preview this cart.")}</p>}
      {result && <div className="space-y-2 text-sm" aria-live="polite">
        <p>{result.promotions?.applied.map(({ name }) => name).join(", ") || "No active promotion applied to this cart."}</p>
        {result.couponError && <p className="text-destructive">{result.couponError}</p>}
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {([
            ["Net revenue", result.profitability.netRevenue],
            ["Estimated component cost", result.profitability.estimatedCost],
            ["Estimated gross profit", result.profitability.grossProfit],
            ["Estimated contribution", result.profitability.contribution],
          ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="font-semibold">{value == null ? "Unavailable" : formatCurrency(value)}</dd></div>)}
          <div><dt>Gross margin</dt><dd className="font-semibold">{result.profitability.grossMargin == null ? "Unavailable" : `${result.profitability.grossMargin}%`}</dd></div>
        </dl>
        {result.profitability.estimatedCost == null ? <p>Cost could not be verified for every item. Check available inventory and serial selections.</p>
          : result.profitability.contribution == null && <p>Enter both selling cost assumptions to estimate contribution.</p>}
      </div>}
    </DialogContent>
  </Dialog>;
}
