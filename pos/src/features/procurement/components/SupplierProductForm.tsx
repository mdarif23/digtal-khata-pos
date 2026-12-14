import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { usePurchaseUnits } from "@/features/purchases/hooks/usePurchaseUnits";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { findCatalogVariants, saveSupplierProduct, type Availability, type CatalogEntry, type CatalogVariant } from "../api/supplierCatalog.api";

export const supplierAvailability: Record<Availability, string> = {
  unknown: "Unknown",
  available: "Reported available",
  unavailable: "Temporarily unavailable",
  discontinued: "Discontinued",
};

const fieldClass = "grid gap-1 text-sm";
const selectClass = "h-9 w-full rounded-md border bg-background px-2 text-sm";

export function textValue(data: FormData, field: string) {
  return String(data.get(field) ?? "").trim() || null;
}

export function numberValue(data: FormData, field: string) {
  const value = textValue(data, field);
  return value === null ? null : Number(value);
}

export function SupplierProductForm({ supplierId, entry, currency, onCancel, onSave }: {
  supplierId: number; entry: CatalogEntry | null; currency: string; onCancel: () => void; onSave: () => void;
}) {
  const businessId = useSessionStore((state) => state.businessId);
  const [search, setSearch] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState("");
  const [variant, setVariant] = useState<CatalogVariant | null>(entry);
  const [availability, setAvailability] = useState<Availability>(entry?.availability ?? "unknown");
  const [selectedUnits, setSelectedUnits] = useState<(number | null)[]>(entry?.offers.map((offer) => offer.uomConversionId) ?? [null]);
  const [addUnit, setAddUnit] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const results = useQuery({
    queryKey: ["supplier-catalog-variants", businessId, submittedSearch],
    queryFn: () => findCatalogVariants(submittedSearch),
    enabled: submittedSearch.length > 0,
  });
  const purchaseUnits = usePurchaseUnits(variant?.variantId ?? null);
  const availableUnits = purchaseUnits.data?.units.filter((unit) => !selectedUnits.includes(unit.uomConversionId)) ?? [];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!variant || saving) return;
    const data = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    try {
      await saveSupplierProduct(supplierId, variant.variantId, {
        supplierCode: textValue(data, "supplierCode"),
        supplierName: textValue(data, "supplierName"),
        supplierBarcode: textValue(data, "supplierBarcode"),
        availability,
        availabilityCheckedOn: textValue(data, "availabilityCheckedOn"),
        leadTimeDays: numberValue(data, "leadTimeDays"),
        notes: textValue(data, "notes"),
        offers: selectedUnits.map((id) => ({
          uomConversionId: id,
          minimumQuantity: numberValue(data, `minimum-${id}`),
          orderIncrement: numberValue(data, `increment-${id}`),
          quotedPrice: numberValue(data, `price-${id}`),
          quotedOn: textValue(data, `quote-date-${id}`),
          validThrough: textValue(data, `valid-through-${id}`),
          priceTiers: data.getAll(`tier-minimum-${id}`).map((minimum, index) => ({
            minimumQuantity: Number(minimum),
            unitPrice: Number(data.getAll(`tier-price-${id}`)[index]),
          })),
        })),
      }, entry === null);
      onSave();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return <div className="space-y-4 rounded-md border p-4">
    <h4 className="font-medium">{entry ? `Edit ${entry.productName} · ${entry.sku}` : "Link an existing variant"}</h4>
    {!entry && <>
      <form className="flex items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        setSubmittedSearch(search.trim());
      }}>
        <label className={`${fieldClass} flex-1`}>Product name or SKU<Input value={search} onChange={(event) => setSearch(event.target.value)} maxLength={100} required /></label>
        <Button type="submit" variant="outline">Search</Button>
      </form>
      {submittedSearch && results.isPending && <p role="status" className="text-sm">Searching variants…</p>}
      {results.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(results.error)}</p>}
      {results.data && <label className={fieldClass}>Matching variant
        <select className={selectClass} value={variant?.variantId ?? ""} onChange={(event) => {
          setVariant(results.data.find((row) => row.variantId === Number(event.target.value)) ?? null);
          setSelectedUnits([null]);
          setAddUnit("");
        }}>
          <option value="">{results.data.length ? "Choose a variant" : "No matches"}</option>
          {results.data.map((row) => <option key={row.variantId} value={row.variantId}>{row.productName} · {row.sku}</option>)}
        </select>
      </label>}
    </>}
    <form onSubmit={(event) => void submit(event)} className="space-y-4">
      {variant && <>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={fieldClass}>Supplier product code<Input name="supplierCode" defaultValue={entry?.supplierCode ?? ""} maxLength={100} /></label>
          <label className={fieldClass}>Supplier product name<Input name="supplierName" defaultValue={entry?.supplierName ?? ""} maxLength={150} /></label>
          <label className={fieldClass}>Supplier barcode<Input name="supplierBarcode" defaultValue={entry?.supplierBarcode ?? ""} maxLength={100} /></label>
          <label className={fieldClass}>Lead time in days<Input name="leadTimeDays" type="number" min={0} max={365} defaultValue={entry?.leadTimeDays ?? ""} /></label>
          <label className={fieldClass}>Availability
            <select className={selectClass} value={availability} onChange={(event) => setAvailability(event.target.value as Availability)}>
              {Object.entries(supplierAvailability).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {availability !== "unknown" && <label className={fieldClass}>Availability checked on<Input name="availabilityCheckedOn" type="date" defaultValue={entry?.availabilityCheckedOn ?? ""} required /></label>}
        </div>
        <label className={fieldClass}>Supplier product notes<Textarea name="notes" defaultValue={entry?.notes ?? ""} maxLength={1000} /></label>
        <div className="space-y-2">
          <h5 className="text-sm font-semibold">Purchase units and prices</h5>
          {purchaseUnits.isError && <p role="alert" className="text-sm text-destructive">Unable to load purchase units.</p>}
          {selectedUnits.map((id) => {
            const old = entry?.offers.find((offer) => offer.uomConversionId === id);
            const unit = purchaseUnits.data?.units.find((option) => option.uomConversionId === id);
            const label = old?.unitName ?? unit?.unitName ?? "Base unit";
            return <fieldset key={id ?? "base"} className="min-w-0 space-y-2 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">{label}{(old?.conversionFactor ?? unit?.conversionFactor ?? 1) !== 1 && ` · ${old?.conversionFactor ?? unit?.conversionFactor} base units`}</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className={fieldClass}>Minimum order quantity<Input name={`minimum-${id}`} type="number" min="0.000001" step="0.000001" defaultValue={old?.minimumQuantity ?? ""} /></label>
                <label className={fieldClass}>Order increment<Input name={`increment-${id}`} type="number" min="0.000001" step="0.000001" defaultValue={old?.orderIncrement ?? ""} /></label>
                <label className={fieldClass}>Quoted price per {label} ({old?.currency ?? currency})<Input name={`price-${id}`} type="number" min={0} step="0.01" defaultValue={old?.quotedPrice ?? ""} /></label>
                <label className={fieldClass}>Quote date<Input name={`quote-date-${id}`} type="date" defaultValue={old?.quotedOn ?? ""} /></label>
                <label className={fieldClass}>Quote valid through<Input name={`valid-through-${id}`} type="date" defaultValue={old?.validThrough ?? ""} /></label>
              </div>
              <OfferTiers unitId={id} unitLabel={label} initial={old?.priceTiers ?? []} />
              <Button type="button" size="sm" variant="ghost" disabled={selectedUnits.length === 1} onClick={() => setSelectedUnits((units) => units.filter((unitId) => unitId !== id))}>
                Remove {label}
              </Button>
            </fieldset>;
          })}
          {availableUnits.length > 0 && <div className="flex items-end gap-2">
            <label className={`${fieldClass} flex-1`}>Additional purchase unit
              <select className={selectClass} value={addUnit} onChange={(event) => setAddUnit(event.target.value)}>
                <option value="">Choose a unit</option>
                {availableUnits.map((unit) => <option key={unit.uomConversionId ?? "base"} value={unit.uomConversionId ?? "base"}>{unit.unitName}</option>)}
              </select>
            </label>
            <Button type="button" variant="outline" disabled={!addUnit || selectedUnits.length >= 30} onClick={() => {
              setSelectedUnits((units) => [...units, addUnit === "base" ? null : Number(addUnit)]);
              setAddUnit("");
            }}>Add unit</Button>
          </div>}
        </div>
      </>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!variant || saving}>{saving ? "Saving…" : "Save catalog entry"}</Button>
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>Cancel</Button>
      </div>
    </form>
  </div>;
}

function OfferTiers({ unitId, unitLabel, initial }: {
  unitId: number | null;
  unitLabel: string;
  initial: { minimumQuantity: number; unitPrice: number }[];
}) {
  const [tiers, setTiers] = useState(() => initial.map((tier, index) => ({ ...tier, key: index })));
  const [nextKey, setNextKey] = useState(initial.length);
  return <div className="space-y-2">
    {tiers.length > 0 && <p className="text-sm font-medium">Quantity price tiers</p>}
    {tiers.map((tier) => <div key={tier.key} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
      <label className={fieldClass}>From quantity ({unitLabel})
        <Input name={`tier-minimum-${unitId}`} type="number" min="0.000001" step="0.000001" defaultValue={tier.minimumQuantity || ""} required />
      </label>
      <label className={fieldClass}>Tier price per {unitLabel}
        <Input name={`tier-price-${unitId}`} type="number" min="0" step="0.01" defaultValue={tier.minimumQuantity ? tier.unitPrice : ""} required />
      </label>
      <Button type="button" size="sm" variant="ghost" onClick={() => setTiers((rows) => rows.filter((row) => row.key !== tier.key))}>Remove tier</Button>
    </div>)}
    <Button type="button" size="sm" variant="outline" disabled={tiers.length >= 20} onClick={() => {
      setTiers((rows) => [...rows, { key: nextKey, minimumQuantity: 0, unitPrice: 0 }]);
      setNextKey(nextKey + 1);
    }}>Add price tier</Button>
  </div>;
}
