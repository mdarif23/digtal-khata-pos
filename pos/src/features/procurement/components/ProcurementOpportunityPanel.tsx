import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { findCatalogVariants, type CatalogVariant } from "../api/supplierCatalog.api";
import { quotationApi, type SupplierChoice } from "../api/supplierQuotation.api";
import { intelligenceApi, type BasketInput, type Opportunities } from "../api/procurementIntelligence.api";

export function procurementMoney(value: number | string | null | undefined, currency: string) {
  return value == null ? "Unavailable" : new Intl.NumberFormat(undefined, { style: "currency", currency }).format(Number(value));
}
export const procurementRate = (value: number | null | undefined) => value == null ? "Unavailable" : `${value.toFixed(1)}%`;
export const panel = "space-y-3 rounded-lg border bg-card p-4";
export const table = "w-full text-left text-sm *:border-b [&_td]:px-2 [&_td]:py-2 [&_th]:px-2 [&_th]:py-2";

type Line = { variant: CatalogVariant; quantity: string };
export function ProcurementOpportunityPanel({ scope, canNotify, initialBasket }: { scope: string; canNotify: boolean; initialBasket?: BasketInput }) {
  const [supplierSearch, setSupplierSearch] = useState("");
  const [variantSearch, setVariantSearch] = useState("");
  const [supplier, setSupplier] = useState<SupplierChoice | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [requiredBy, setRequiredBy] = useState("");
  const [threshold, setThreshold] = useState("100");
  const [request, setRequest] = useState<BasketInput | null>(initialBasket ?? null);
  const [comparison, setComparison] = useState<Opportunities | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const suppliers = useQuery({ queryKey: ["procurement-intelligence", scope, "suppliers", supplierSearch.trim()],
    enabled: supplierSearch.trim().length >= 2, queryFn: () => quotationApi.suppliers(supplierSearch.trim()) });
  const variants = useQuery({ queryKey: ["procurement-intelligence", scope, "variants", variantSearch.trim()],
    enabled: variantSearch.trim().length >= 2, queryFn: () => findCatalogVariants(variantSearch.trim(), true) });

  const linked = useQuery({ queryKey: ["procurement-intelligence", scope, "linked-basket", initialBasket],
    enabled: initialBasket !== undefined && request === initialBasket,
    queryFn: () => intelligenceApi.opportunities(initialBasket!) });
  const result = comparison ?? (request === initialBasket ? linked.data ?? null : null);

  function clearComparison() { setComparison(null); setRequest(null); setStatus(""); setError(""); }

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supplier || !lines.length) return;
    const basket = { currentSupplierId: supplier.id, requiredBy: requiredBy || null,
      lines: lines.map(({ variant, quantity }) => ({ variantId: variant.variantId, quantity: Number(quantity) })) };
    clearComparison();
    setBusy(true);
    try { setComparison(await intelligenceApi.opportunities(basket)); setRequest(basket); }
    catch (err) { setError(getErrorMessage(err)); }
    finally { setBusy(false); }
  }

  async function notify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request) return;
    setError(""); setStatus(""); setBusy(true);
    try {
      const outcome = await intelligenceApi.notify(request, Number(threshold));
      setStatus(outcome.created ? "Branch alert recorded." : "The current comparison has no new alert at that threshold.");
    } catch (err) { setError(getErrorMessage(err)); }
    finally { setBusy(false); }
  }

  return <>
    <form className={panel} onSubmit={(event) => void compare(event)}>
      <fieldset disabled={busy} className="space-y-3">
        <h2 className="font-semibold">Compare a purchasing basket</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <label className="grid gap-1 text-sm">Find the current supplier<Input value={supplierSearch} maxLength={100}
              onChange={(event) => setSupplierSearch(event.target.value)} placeholder="Supplier name" /></label>
            {supplier && <p className="text-sm">Current supplier <strong>{supplier.name}</strong></p>}
            {suppliers.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(suppliers.error)}</p>}
            {suppliers.data?.map((row) => <Button key={row.id} size="sm" variant="outline" type="button" className="mr-1 mb-1"
              onClick={() => { setSupplier(row); setSupplierSearch(""); clearComparison(); }}>{row.name}</Button>)}
            <label className="grid gap-1 text-sm">Required delivery date<Input type="date" value={requiredBy} onChange={(event) => {
              setRequiredBy(event.target.value); clearComparison();
            }} /></label>
          </div>
          <div className="space-y-2">
            <label className="grid gap-1 text-sm">Find variants<Input value={variantSearch} maxLength={100} onChange={(event) => setVariantSearch(event.target.value)} placeholder="Product name or SKU" /></label>
            {variants.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(variants.error)}</p>}
            {variants.data?.filter((row) => !lines.some(({ variant }) => variant.variantId === row.variantId)).map((row) =>
              <Button key={row.variantId} size="sm" variant="outline" type="button" disabled={lines.length >= 4} className="mr-1 mb-1"
                onClick={() => { setLines([...lines, { variant: row, quantity: "" }]); setVariantSearch(""); clearComparison(); }}>
                Add {row.productName} ({row.sku})
              </Button>)}
            {lines.map(({ variant, quantity }) => <div key={variant.variantId} className="flex items-end gap-2">
              <label className="grid flex-1 gap-1 text-sm">{variant.productName} ({variant.sku}) · Base quantity
                <Input type="number" value={quantity} required min="0.001" max="99999999" step="0.001" onChange={(event) => {
                  setLines(lines.map((line) => line.variant.variantId === variant.variantId ? { ...line, quantity: event.target.value } : line));
                  clearComparison();
                }} />
              </label>
              <Button type="button" variant="ghost" aria-label={`Remove ${variant.sku}`} onClick={() => {
                setLines(lines.filter((line) => line.variant.variantId !== variant.variantId)); clearComparison();
              }}>Remove</Button>
            </div>)}
          </div>
        </div>
        <Button type="submit" disabled={!supplier || !lines.length || busy}>{busy && !result ? "Comparing…" : "Compare landed estimates"}</Button>
      </fieldset>
    </form>
    {linked.isError && request === initialBasket && <p role="alert" className="text-sm text-destructive">{getErrorMessage(linked.error)}</p>}
    {request && request === initialBasket && linked.isPending && <p role="status" className="text-sm">Rechecking the alerted basket…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {result && <section className={panel}>
      <h2 className="font-semibold">Potential savings and consolidation</h2>
      <p className="text-sm text-muted-foreground">Alternatives use the selected quantities, valid catalog prices, and known supplier freight. A single combined order and a supplier switch are independent scenarios.</p>
      {!result.suppliers.length && <p className="text-sm">No supplier catalog offers match this basket.</p>}
      {result.suppliers.length > 0 && <div className="overflow-x-auto"><table className={table}>
        <thead><tr><th>Supplier</th><th>Estimated landed</th><th>Potential saving</th><th>Delivery and terms</th><th>Consolidation</th></tr></thead>
        <tbody>{result.suppliers.map((row) => <tr key={row.supplierId}>
          <td className="min-w-48 align-top"><Link className="text-primary underline" to={`/procurement/suppliers/${row.supplierId}`}>{row.supplierName}</Link>
            {row.supplierId === result.currentSupplierId && <div className="text-xs">Current supplier</div>}
            {row.issues.map((issue) => <div key={issue} className="text-xs text-muted-foreground">{issue}</div>)}
            <details className="mt-1 text-xs"><summary>Pricing evidence</summary>
              {row.lines.map((line) => <p key={line.variantId}>
                {result.variants.find((variant) => variant.variantId === line.variantId)?.name ?? line.variantId} · {line.enteredQuantity ?? "—"} {line.unitName ?? ""}
                {" · "}{procurementMoney(line.quotedUnitPrice, result.currency)}{line.tierMinimum != null && ` · tier begins at ${line.tierMinimum}`}
              </p>)}
            </details>
          </td>
          <td className="align-top">{procurementMoney(row.landed, result.currency)}
            {row.freight !== null && <div className="text-xs text-muted-foreground">Freight {procurementMoney(row.freight, result.currency)}</div>}</td>
          <td className="align-top">{row.saving !== null ? procurementMoney(row.saving, result.currency) : "—"}</td>
          <td className="min-w-40 align-top">
            <div>{row.deliveryDays === null ? "Lead time unrecorded" : `${row.deliveryDays} days estimated`}</div>
            {row.validThrough && <div className="text-xs">Valid through {row.validThrough}</div>}
            {row.commercial?.paymentDays != null && <div className="text-xs">Net {row.commercial.paymentDays} days</div>}
            {row.commercial?.qualityScore != null && <div className="text-xs">Saved quality score {row.commercial.qualityScore}/100</div>}
            {row.commercial?.scoreDate && row.commercial.onTime != null && <div className="text-xs">On time {procurementRate(row.commercial.onTime)} · {row.commercial.eligibleDeliveryOrders} orders</div>}
          </td>
          <td className="align-top">{row.consolidation ? <>
            <strong>{procurementMoney(row.consolidation.saving, result.currency)} estimated saving</strong>
            <p className="text-xs">{procurementMoney(row.consolidation.separate, result.currency)} separately · {procurementMoney(row.consolidation.combined, result.currency)} combined</p>
          </> : "—"}</td>
        </tr>)}</tbody>
      </table></div>}
      {canNotify && result.suppliers.some(({ saving }) => saving !== null) && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void notify(event)}>
        <label className="grid gap-1 text-sm">Branch alert threshold ({result.currency})<Input type="number" min="0.01" max="99999999.99" step="0.01" required
          value={threshold} onChange={(event) => setThreshold(event.target.value)} /></label>
        <Button type="submit" variant="outline" disabled={busy}>Create in-app alert</Button>
      </form>}
      {status && <p role="status" className="text-sm">{status}</p>}
    </section>}
  </>;
}
