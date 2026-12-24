import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { findCatalogVariants, type CatalogVariant } from "../api/supplierCatalog.api";
import { compareSupplierOffers, type ComparisonLine, type ComparisonMethod } from "../api/supplierComparison.api";
import { formatProcurementAmount } from "../utils/priceMath";
import { supplierAvailability } from "./SupplierProductForm";

const landedLabels = { posted: "Posted", pending: "Allocation pending", batch_only: "Recorded batch cost", unavailable: "Unavailable" } as const;

export function SupplierComparisonPanel({ variant }: { variant: CatalogVariant }) {
  const businessId = useSessionStore((state) => state.businessId);
  const locationId = useSessionStore((state) => state.activeLocationId);
  return <SupplierComparison key={`${businessId}:${locationId}:${variant.variantId}`} initial={variant} />;
}

function SupplierComparison({ initial }: { initial: CatalogVariant }) {
  const [lines, setLines] = useState([initial]);
  const [method, setMethod] = useState<ComparisonMethod>("value");
  const find = useMutation({ mutationFn: (search: string) => findCatalogVariants(search, true) });
  const compare = useMutation({ mutationFn: ({ quantities, allocation }: { quantities: ComparisonLine[]; allocation: ComparisonMethod }) =>
    compareSupplierOffers(quantities, allocation) });
  const amount = (value: number | null | undefined) => formatProcurementAmount(value, compare.data?.currency);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    compare.mutate({
      quantities: lines.map(({ variantId }) => ({ variantId, quantity: Number(fields.get(`quantity-${variantId}`)) })),
      allocation: method,
    });
  }

  return <Card>
    <CardHeader>
      <CardTitle className="text-base">Supplier and landed-cost comparison</CardTitle>
      <CardDescription>Enter quantities in base units. Each estimate prices the same basket from one supplier and allocates shared delivery charges once.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <form className="space-y-3" onSubmit={submit}>
        {lines.map((line) => <div key={line.variantId} className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-48 flex-1 gap-1 text-sm">{line.productName} · {line.sku}
            <Input aria-label={`Quantity for ${line.productName} (${line.sku})`} name={`quantity-${line.variantId}`}
              type="number" min="0.001" step="0.001" max="99999999" defaultValue={1} required />
          </label>
          {line.variantId !== initial.variantId && <Button type="button" variant="ghost"
            onClick={() => { setLines((items) => items.filter((item) => item.variantId !== line.variantId)); compare.reset(); }}>Remove</Button>}
        </div>)}
        <div className="flex flex-wrap items-end gap-2">
          {lines.length > 1 && <label className="grid gap-1 text-sm">Allocate shared charges by
            <select className="h-9 rounded-md border bg-background px-2" value={method}
              onChange={(event) => { setMethod(event.target.value as ComparisonMethod); compare.reset(); }}>
              <option value="value">Merchandise value</option>
              <option value="quantity">Base quantity</option>
            </select>
          </label>}
          <Button type="submit" disabled={compare.isPending}>{compare.isPending ? "Comparing…" : "Compare suppliers"}</Button>
        </div>
      </form>
      {lines.length < 20 && <details className="rounded-md border p-3">
        <summary className="cursor-pointer text-sm font-medium">Add another variant to the basket</summary>
        <form className="mt-3 flex items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          const search = String(new FormData(event.currentTarget).get("search") ?? "").trim();
          if (search) find.mutate(search);
        }}>
          <label className="grid flex-1 gap-1 text-sm">Product name or SKU<Input name="search" required maxLength={100} /></label>
          <Button type="submit" variant="outline" disabled={find.isPending}>Search</Button>
        </form>
        {find.isError && <p role="alert" className="mt-2 text-sm text-destructive">{getErrorMessage(find.error)}</p>}
        {find.data?.length === 0 && <p className="mt-2 text-sm text-muted-foreground">No matching variants.</p>}
        {find.data?.map((variant) => <Button key={variant.variantId} type="button" variant="ghost" className="mt-2"
          disabled={lines.some((line) => line.variantId === variant.variantId)}
          onClick={() => { setLines((items) => [...items, variant]); compare.reset(); }}>{variant.productName} · {variant.sku}</Button>)}
      </details>}
      {compare.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(compare.error)}</p>}
      {compare.data?.suppliers.length === 0 && <p className="text-sm text-muted-foreground">No supplier offers or receipts for this basket.</p>}
      {compare.data?.suppliers.map((supplier) => <article key={supplier.supplierId} className="space-y-3 rounded-md border p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h4 className="font-semibold">{supplier.supplierName}</h4>
          {supplier.estimatedLandedTotal !== null && supplier.estimatedLandedTotal === compare.data.lowestEstimatedTotal && <Badge>Lowest estimated landed cost</Badge>}
        </div>
        <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
          <div><dt className="text-muted-foreground">Merchandise</dt><dd>{amount(supplier.merchandise)}</dd></div>
          <div><dt className="text-muted-foreground">Delivery</dt><dd>{amount(supplier.deliveryFee)}</dd></div>
          <div><dt className="text-muted-foreground">Estimated landed total</dt><dd className="font-semibold">{amount(supplier.estimatedLandedTotal)}</dd></div>
        </dl>
        {[...supplier.issues, ...supplier.notes].map((message) => <p key={message} className="text-sm text-muted-foreground">{message}</p>)}
        <ul className="space-y-2">
          {supplier.lines.map((line) => {
            const variant = compare.data.variants.find((row) => row.variantId === line.variantId);
            return <li key={line.variantId} className="space-y-1 border-t pt-2 text-sm">
              <p className="font-medium">{variant?.name} · {variant?.sku} · {line.quantity} {variant?.unit ?? "base units"} {line.preferred && <Badge variant="secondary">Preferred</Badge>}</p>
              <p className="text-muted-foreground">
                {supplierAvailability[line.availability]}{line.availabilityCheckedOn ? ` on ${line.availabilityCheckedOn}` : ""}
                {line.leadTimeDays === null ? "" : ` · ${line.leadTimeDays} days lead time`}
              </p>
              {line.issues.map((issue) => <p key={issue}>{issue}</p>)}
              {line.offers.map((offer) => <div key={offer.offerId} className="pl-3">
                <p>{offer.offerId === line.selectedOfferId ? "Selected quote · " : ""}{offer.enteredQuantity} × {offer.unitName} at {formatProcurementAmount(offer.unitPrice, offer.quoteCurrency)}
                  {offer.tierMinimum === null ? "" : ` · Tier from ${offer.tierMinimum}`}
                  {offer.validThrough ? ` · Valid through ${offer.validThrough}` : ""}</p>
                {offer.issues.length > 0 && <p className="text-muted-foreground">{offer.issues.join(" · ")}</p>}
                {offer.notes.map((note) => <p key={note} className="text-muted-foreground">{note}</p>)}
              </div>)}
              {line.estimatedLandedUnitCost !== null && <p>Estimated landed per base unit {amount(line.estimatedLandedUnitCost)} · Allocated charges {amount(line.allocatedCharges)}</p>}
              {line.historical && <p className="text-muted-foreground">
                Latest receipt {line.historical.receivedOn} · Actual per base unit {formatProcurementAmount(line.historical.actualUnitCost, line.historical.currency)}
                {" · Historical landed "}{formatProcurementAmount(line.historical.landedUnitCost, line.historical.currency)} ({landedLabels[line.historical.landedStatus]})
              </p>}
            </li>;
          })}
        </ul>
      </article>)}
    </CardContent>
  </Card>;
}
