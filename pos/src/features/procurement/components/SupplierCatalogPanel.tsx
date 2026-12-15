import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { fetchSupplierCatalog, putSupplierPreference, putSupplierTerms, type CatalogEntry, type CatalogResponse, type PreferenceScope } from "../api/supplierCatalog.api";
import { numberValue, SupplierProductForm, supplierAvailability, textValue } from "./SupplierProductForm";

function SupplierTermsForm({ supplierId, data, canEdit, refresh }: {
  supplierId: number; data: CatalogResponse; canEdit: boolean; refresh: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const { terms, currency } = data;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setSaving(true);
    setMessage("");
    setFailed(false);
    try {
      await putSupplierTerms(supplierId, {
        paymentTermDays: numberValue(values, "paymentTermDays"),
        standardDeliveryFee: numberValue(values, "standardDeliveryFee"),
        freeDeliveryMinimum: numberValue(values, "freeDeliveryMinimum"),
        advancePaymentPercent: numberValue(values, "advancePaymentPercent"),
        returnPolicy: textValue(values, "returnPolicy"),
        servesCurrentLocation: values.has("servesCurrentLocation"),
      });
      setMessage("Supplier terms saved.");
      refresh();
    } catch (err) {
      setMessage(getErrorMessage(err));
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const fields = [
    { name: "paymentTermDays", label: "Payment term in days", max: 365, step: "1" },
    { name: "standardDeliveryFee", label: `Standard delivery fee (${currency})`, max: 9999999999.99, step: "0.01" },
    { name: "freeDeliveryMinimum", label: `Free delivery minimum (${currency})`, max: 9999999999.99, step: "0.01" },
    { name: "advancePaymentPercent", label: "Advance payment (%)", max: 100, step: "0.01" },
  ] as const;
  return <details className="rounded-md border p-3">
    <summary className="cursor-pointer text-sm font-medium">Commercial terms</summary>
    <form className="mt-3 space-y-3" onSubmit={(event) => void submit(event)}>
      <fieldset disabled={!canEdit || saving} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          {fields.map(({ name, label, max, step }) => <label key={name} className="grid gap-1 text-sm">{label}
            <Input name={name} type="number" min={0} max={max} step={step} defaultValue={terms?.[name] ?? ""} />
          </label>)}
          {terms?.currency && terms.currency !== currency && <p className="text-sm text-warning sm:col-span-2">Saved delivery amounts are in {terms.currency}. Review them before saving in {currency}.</p>}
        </div>
        <label className="grid gap-1 text-sm">Supplier return policy<Textarea name="returnPolicy" defaultValue={terms?.returnPolicy ?? ""} maxLength={1000} /></label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="servesCurrentLocation" defaultChecked={data.servesCurrentLocation} />Confirmed service at this location</label>
        {canEdit && <Button type="submit" size="sm">{saving ? "Saving…" : "Save terms"}</Button>}
      </fieldset>
      {message && <p role={failed ? "alert" : "status"} className={failed ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{message}</p>}
    </form>
  </details>;
}

function PreferenceControls({ supplierId, data, entry, canEdit, refresh }: {
  supplierId: number; data: CatalogResponse; entry?: CatalogEntry; canEdit: boolean; refresh: () => Promise<unknown>;
}) {
  const [scope, setScope] = useState<PreferenceScope>(entry ? "variant" : "business");
  const [atLocation, setAtLocation] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const targetId = scope === "variant" ? entry!.variantId : scope === "product" ? entry!.productId : null;
  const assigned = data.preferences.filter((preference) =>
    preference.productId === (scope === "product" ? targetId : null) &&
    preference.variantId === (scope === "variant" ? targetId : null));
  const preferred = assigned.some((preference) => (preference.locationId !== null) === atLocation);
  async function save() {
    setSaving(true);
    setError("");
    try {
      await putSupplierPreference(supplierId, { scope, targetId, atLocation, preferred: !preferred });
      await refresh();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  if (!canEdit) {
    const visible = entry ? data.preferences.filter((p) => p.variantId === entry.variantId || p.productId === entry.productId) : assigned;
    return visible.map((p) => <p className="text-xs text-muted-foreground" key={`${p.productId}:${p.variantId}:${p.locationId}`}>
      Preferred {p.productId ? "for this product" : p.variantId ? "for this variant" : "supplier"} · {p.locationId === null ? "All locations" : "This location"}
    </p>);
  }
  return <div className="space-y-1">
    <div className="flex flex-wrap items-center gap-2">
      {entry && <select aria-label="Preference scope" className="h-8 rounded-md border bg-background px-2 text-sm" value={scope} onChange={(event) => setScope(event.target.value as PreferenceScope)}>
        <option value="variant">This variant</option>
        <option value="product">This product</option>
      </select>}
      <select aria-label="Preference location" className="h-8 rounded-md border bg-background px-2 text-sm" value={atLocation ? "location" : "all"} onChange={(event) => setAtLocation(event.target.value === "location")}>
        <option value="all">All locations</option>
        <option value="location">This location</option>
      </select>
      <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void save()}>
        {preferred ? "Clear preference" : "Set preferred supplier"}
      </Button>
    </div>
    {preferred && <p className="text-xs text-muted-foreground">Preferred supplier for this scope.</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

export function SupplierCatalogPanel({ supplierId, canEdit }: { supplierId: number; canEdit: boolean }) {
  const businessId = useSessionStore((state) => state.businessId);
  const locationId = useSessionStore((state) => state.activeLocationId);
  return <SupplierCatalog key={`${businessId}:${locationId}:${supplierId}`}
    businessId={businessId} locationId={locationId} supplierId={supplierId} canEdit={canEdit} />;
}

function SupplierCatalog({ supplierId, canEdit, businessId, locationId }: {
  supplierId: number; canEdit: boolean; businessId: number | null; locationId: number | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<CatalogEntry | "new" | null>(null);
  const catalog = useQuery({
    queryKey: ["supplier-catalog", businessId, locationId, supplierId, page],
    queryFn: () => fetchSupplierCatalog(supplierId, page),
    enabled: expanded,
  });
  const data = catalog.data;
  return <details className="rounded-lg border bg-card p-4" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer text-base font-semibold">Supplier catalog</summary>
    {expanded && <div className="mt-4 space-y-4">
      {catalog.isPending && <p role="status" className="text-sm">Loading catalog…</p>}
      {catalog.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(catalog.error)}</p>}
      {data && <>
        <SupplierTermsForm supplierId={supplierId} data={data} canEdit={canEdit} refresh={() => void catalog.refetch()} />
        <section className="space-y-2">
          <h4 className="text-sm font-semibold">Business supplier preference</h4>
          <PreferenceControls supplierId={supplierId} data={data} canEdit={canEdit} refresh={catalog.refetch} />
        </section>
        {canEdit && !editing && <Button type="button" variant="outline" onClick={() => setEditing("new")}>Link product variant</Button>}
        {editing && <SupplierProductForm key={editing === "new" ? "new" : editing.id} supplierId={supplierId}
          entry={editing === "new" ? null : editing} currency={data.currency} onCancel={() => setEditing(null)}
          onSave={() => {
            setEditing(null);
            void catalog.refetch();
          }} />}
        {data.entries.length === 0 && <p className="text-sm text-muted-foreground">No variants linked to this supplier.</p>}
        <ul className="space-y-3">
          {data.entries.map((entry) => <li key={entry.id} className="space-y-2 rounded-md border p-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-medium">{entry.productName} · {entry.sku}</p>
                <p className="text-sm text-muted-foreground">
                  {[entry.supplierName, entry.supplierCode, entry.supplierBarcode, supplierAvailability[entry.availability], entry.availabilityCheckedOn,
                    entry.leadTimeDays === null ? null : `${entry.leadTimeDays} days lead time`].filter(Boolean).join(" · ")}
                </p>
              </div>
              {canEdit && <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(entry)}>Edit</Button>}
            </div>
            {entry.notes && <p className="text-sm">{entry.notes}</p>}
            <ul className="list-inside list-disc text-sm">
              {entry.offers.map((offer) => <li key={offer.uomConversionId ?? "base"}>
                {[
                  offer.unitName,
                  offer.conversionFactor === 1 ? null : `${offer.conversionFactor} base units`,
                  offer.quotedPrice === null ? null : `${offer.currency} ${offer.quotedPrice.toFixed(2)} quoted ${offer.quotedOn}`,
                  offer.validThrough ? `Valid through ${offer.validThrough}` : null,
                  offer.minimumQuantity ? `Minimum ${offer.minimumQuantity}` : null,
                  offer.orderIncrement ? `Increment ${offer.orderIncrement}` : null,
                  ...(offer.priceTiers ?? []).map((tier) =>
                    `From ${tier.minimumQuantity} at ${offer.currency} ${tier.unitPrice.toFixed(2)}`),
                ].filter(Boolean).join(" · ")}
              </li>)}
            </ul>
            <PreferenceControls supplierId={supplierId} data={data} entry={entry} canEdit={canEdit} refresh={catalog.refetch} />
          </li>)}
        </ul>
        {(page > 1 || data.hasNextPage) && <div className="flex items-center gap-3 text-sm">
          <Button type="button" size="sm" variant="outline" disabled={page === 1 || !!editing} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {page}</span>
          <Button type="button" size="sm" variant="outline" disabled={!data.hasNextPage || !!editing} onClick={() => setPage(page + 1)}>Next</Button>
        </div>}
      </>}
    </div>}
  </details>;
}
