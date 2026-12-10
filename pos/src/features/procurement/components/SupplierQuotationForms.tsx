import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { usePurchaseUnits } from "@/features/purchases/hooks/usePurchaseUnits";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { findCatalogVariants } from "../api/supplierCatalog.api";
import { quotationApi, type Offer, type RevisionInput, type RfqItem, type SupplierChoice, type Tier } from "../api/supplierQuotation.api";

const field = "grid gap-1.5 text-sm";
const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";
const select = "h-9 rounded-md border border-input bg-background px-2 text-sm";

function optional(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim() || null;
}

export function RequestForm({ scope, onCreated, onCancel }: { scope: string; onCreated: (id: number) => void; onCancel: () => void }) {
  const [variantSearch, setVariantSearch] = useState("");
  const [supplierSearch, setSupplierSearch] = useState("");
  const [items, setItems] = useState<{ variantId: number; label: string }[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierChoice[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const variants = useQuery({ queryKey: ["rfq", scope, "variants", variantSearch.trim()],
    queryFn: () => findCatalogVariants(variantSearch.trim(), true), enabled: variantSearch.trim().length >= 2 });
  const results = useQuery({ queryKey: ["rfq", scope, "suppliers", supplierSearch.trim()],
    queryFn: () => quotationApi.suppliers(supplierSearch.trim()), enabled: supplierSearch.trim().length >= 2 });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError("");
    setPending(true);
    try {
      const result = await quotationApi.create({
        title: String(data.get("title")), notes: optional(data, "notes"),
        supplierIds: suppliers.map(({ id }) => id),
        items: items.map(({ variantId }) => ({ variantId, quantity: Number(data.get(`quantity-${variantId}`)) })),
      });
      onCreated(result.id);
    } catch (error) {
      setError(getErrorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return <form onSubmit={(event) => void submit(event)} className="rounded-lg border bg-card p-4">
    <fieldset disabled={pending} className="space-y-4">
      <h2 className="font-semibold">New quotation request</h2>
      <label className={field}>Title<Input name="title" required maxLength={120} /></label>
      <label className={field}>Supplier instructions<Textarea name="notes" maxLength={300} /></label>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="space-y-2">
          <label className={field}>Find variants<Input value={variantSearch} maxLength={100} onChange={(event) => setVariantSearch(event.target.value)} placeholder="Product name or SKU" /></label>
          {variants.isError && <p role="alert">Variant search failed.</p>}
          {variants.isSuccess && !variants.data.length && <p className="text-sm">No matching variants.</p>}
          {(variants.data ?? []).filter((match) => !items.some((item) => item.variantId === match.variantId)).map((match) =>
            <Button key={match.variantId} type="button" variant="outline" size="sm" className="mr-1 mb-1" disabled={items.length >= 20}
              onClick={() => { setItems([...items, { variantId: match.variantId, label: `${match.productName} (${match.sku})` }]); setVariantSearch(""); }}>
              Add {match.productName} ({match.sku})
            </Button>)}
          {items.map((item) => <div key={item.variantId} className="flex items-end gap-2">
            <label className={`${field} flex-1`}>{item.label} · Base quantity
              <Input name={`quantity-${item.variantId}`} type="number" min="0.001" step="0.001" required />
            </label>
            <Button type="button" variant="ghost" aria-label={`Remove ${item.label}`} onClick={() => setItems(items.filter((selected) => selected !== item))}>Remove</Button>
          </div>)}
        </section>
        <section className="space-y-2">
          <label className={field}>Find suppliers<Input value={supplierSearch} maxLength={100} onChange={(event) => setSupplierSearch(event.target.value)} placeholder="Supplier name" /></label>
          {results.isError && <p role="alert">Supplier search failed.</p>}
          {results.isSuccess && !results.data.length && <p className="text-sm">No matching suppliers.</p>}
          {(results.data ?? []).filter((match) => !suppliers.some(({ id }) => id === match.id)).map((match) =>
            <Button key={match.id} type="button" variant="outline" size="sm" className="mr-1 mb-1" disabled={suppliers.length >= 10}
              onClick={() => { setSuppliers([...suppliers, match]); setSupplierSearch(""); }}>Add {match.name}</Button>)}
          {suppliers.map((supplier) => <div key={supplier.id} className="flex items-center justify-between text-sm">
            {supplier.name}
            <Button type="button" variant="ghost" aria-label={`Remove ${supplier.name}`} onClick={() => setSuppliers(suppliers.filter(({ id }) => id !== supplier.id))}>Remove</Button>
          </div>)}
        </section>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={!items.length || !suppliers.length}>{pending ? "Creating…" : "Create request"}</Button>
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </fieldset>
  </form>;
}

function QuoteLine({ item, quoted }: { item: RfqItem; quoted: RevisionInput["items"][number] | undefined }) {
  const { data } = usePurchaseUnits(item.variantId);
  const [included, setIncluded] = useState(quoted !== undefined);
  const [tierKeys, setTierKeys] = useState((quoted?.tiers ?? []).map((_, index) => index));
  const [nextTierKey, setNextTierKey] = useState(tierKeys.length);
  const key = String(item.variantId);
  const currencyFields = [
    ["unitPrice", "Unit price", quoted?.unitPrice ?? ""],
    ["discount", "Line discount", quoted?.discount ?? 0],
    ["tax", "Line tax", quoted?.tax ?? 0],
    ["recoverableTax", "Recoverable line tax", quoted?.recoverableTax ?? 0],
  ] as const;

  return <fieldset className="space-y-2 rounded-md border p-3">
    <label className="flex items-center gap-2 text-sm font-medium">
      <input type="checkbox" name={`include-${key}`} checked={included} onChange={(event) => setIncluded(event.target.checked)} />
      {item.label} · Requested {item.quantity} {item.baseUnit}
    </label>
    {included && <>
      <div className={grid}>
        <label className={field}>Purchase unit
          <select name={`unit-${key}`} className={select} defaultValue={quoted?.uomConversionId ?? ""}>
            <option value="">{item.baseUnit} (base)</option>
            {quoted?.uomConversionId != null && !data?.units.some((unit) => unit.uomConversionId === quoted.uomConversionId) &&
              <option value={quoted.uomConversionId}>Previous packaging</option>}
            {data?.units.filter((unit) => unit.uomConversionId !== null).map((unit) =>
              <option key={unit.uomConversionId} value={unit.uomConversionId!}>{unit.unitName} × {unit.conversionFactor}</option>)}
          </select>
        </label>
        <label className={field}>Quoted quantity<Input required name={`quantity-${key}`} defaultValue={quoted?.quantity ?? item.quantity} type="number" min="0.001" step="0.001" /></label>
        {currencyFields.map(([name, label, value]) => <label key={name} className={field}>{label}
          <Input required name={`${name}-${key}`} type="number" min="0" step="0.01" defaultValue={value} />
        </label>)}
      </div>
      {tierKeys.map((tierKey) => <div className="flex flex-wrap items-end gap-2" key={tierKey}>
        <label className={field}>Tier minimum quantity<Input name={`tierQty-${key}`} type="number" min="0.001" step="0.001" defaultValue={quoted?.tiers[tierKey]?.minimumQuantity} required /></label>
        <label className={field}>Tier unit price<Input name={`tierPrice-${key}`} type="number" min="0" step="0.01" defaultValue={quoted?.tiers[tierKey]?.unitPrice} required /></label>
        <Button type="button" size="sm" variant="ghost" onClick={() => setTierKeys(tierKeys.filter((id) => id !== tierKey))}>Remove tier</Button>
      </div>)}
      <Button type="button" size="sm" variant="outline" disabled={tierKeys.length >= 20}
        onClick={() => { setTierKeys([...tierKeys, nextTierKey]); setNextTierKey(nextTierKey + 1); }}>Add price tier</Button>
    </>}
  </fieldset>;
}

export function RevisionForm({ offer, items, today, currency, onSaved, onCancel }: {
  offer: Offer; items: RfqItem[]; today: string; currency: string; onSaved: () => void; onCancel: () => void;
}) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const terms = offer.terms;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const lines = items.filter(({ variantId }) => data.has(`include-${variantId}`)).map(({ variantId }) => {
      const tierPrices = data.getAll(`tierPrice-${variantId}`);
      const tiers: Tier[] = data.getAll(`tierQty-${variantId}`).map((minimum, index) => ({
        minimumQuantity: Number(minimum), unitPrice: Number(tierPrices[index]),
      }));
      return {
        variantId, tiers, uomConversionId: Number(data.get(`unit-${variantId}`)) || null,
        quantity: Number(data.get(`quantity-${variantId}`)), unitPrice: Number(data.get(`unitPrice-${variantId}`)),
        discount: Number(data.get(`discount-${variantId}`)), tax: Number(data.get(`tax-${variantId}`)),
        recoverableTax: Number(data.get(`recoverableTax-${variantId}`)),
      };
    });
    if (!lines.length) { setError("Select at least one quoted line."); return; }
    setError("");
    setPending(true);
    try {
      await quotationApi.revise(offer.id, {
        version: offer.version, reference: String(data.get("reference")),
        quotedOn: String(data.get("quotedOn")), validThrough: String(data.get("validThrough")),
        expectedDeliveryDate: optional(data, "expectedDeliveryDate"), paymentTerms: optional(data, "paymentTerms"),
        documentUrl: optional(data, "documentUrl"), notes: optional(data, "notes"),
        orderDiscount: Number(data.get("orderDiscount")), orderTax: Number(data.get("orderTax")),
        recoverableOrderTax: Number(data.get("recoverableOrderTax")), shipping: Number(data.get("shipping")), items: lines,
      });
      onSaved();
    } catch (error) {
      setError(getErrorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return <form onSubmit={(event) => void submit(event)} className="rounded-md border bg-muted/20 p-3">
    <fieldset disabled={pending} className="space-y-3">
      <h4 className="font-semibold">{terms ? "Record a revision" : "Record supplier quote"} · {currency}</h4>
      <div className={grid}>
        <label className={field}>Supplier reference<Input name="reference" defaultValue={terms?.reference} maxLength={120} required /></label>
        <label className={field}>Quoted on<Input name="quotedOn" type="date" defaultValue={terms?.quotedOn ?? today} max={today} required /></label>
        <label className={field}>Valid through<Input name="validThrough" type="date" defaultValue={terms?.validThrough} required /></label>
        <label className={field}>Expected delivery<Input name="expectedDeliveryDate" type="date" defaultValue={terms?.expectedDeliveryDate ?? ""} /></label>
        <label className={field}>Payment terms<Input name="paymentTerms" defaultValue={terms?.paymentTerms ?? ""} maxLength={300} /></label>
        <label className={field}>Supporting document URL<Input name="documentUrl" type="url" defaultValue={terms?.documentUrl ?? ""} maxLength={1500} /></label>
        {([["orderDiscount", "Order discount"], ["orderTax", "Order tax"], ["recoverableOrderTax", "Recoverable order tax"], ["shipping", "Freight"]] as const).map(([name, label]) =>
          <label className={field} key={name}>{label}<Input name={name} type="number" min="0" step="0.01" defaultValue={terms?.[name] ?? 0} required /></label>)}
      </div>
      <label className={field}>Notes<Textarea name="notes" defaultValue={terms?.notes ?? ""} maxLength={300} /></label>
      {items.map((item) => <QuoteLine key={item.variantId} item={item} quoted={terms?.items.find((line) => line.variantId === item.variantId)} />)}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit">{pending ? "Saving…" : "Save quoted terms"}</Button>
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </fieldset>
  </form>;
}
