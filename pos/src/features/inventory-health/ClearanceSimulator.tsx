import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Calculator, TriangleAlert } from "lucide-react";
import { Link } from "react-router";
import { EmptyState } from "@/components/common/EmptyState";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatNumber } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getVariantHealth } from "./inventoryHealth.api";
import { previewClearance, type ClearanceQuote, type ClearanceRequest } from "./inventoryActions.api";
import { healthMoney, healthQuantity } from "./inventoryHealth.presentation";
import { clearancePromotionLink } from "./inventoryOperations.api";
import { filterSelectClass } from "./StockWorklist";

const adjustments = ["price", "percentage", "fixed"] as const;

function Quote({ quote }: { quote: ClearanceQuote }) {
  const money = (value: number | null) => healthMoney(value === null ? null : String(value), quote.currency);
  return <Card>
    <CardHeader>
      <CardTitle>Estimated outcome</CardTitle>
      <CardDescription>
        {formatNumber(quote.quantity)} units · Current unit price {money(quote.listPrice)} · Proposed unit price {money(quote.unitPrice)}
      </CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <dl className="grid grid-cols-2 gap-3 xl:grid-cols-3">
        {[
          ["Revenue before tax", money(quote.revenue)], ["Estimated cash proceeds", money(quote.cashProceeds)],
          ["Tax included or collected", money(quote.tax)], ["Estimated inventory cost released", money(quote.costReleased)],
          ["Estimated gross profit", money(quote.grossProfit)], ["Gross margin", quote.marginPercent === null ? "—" : `${formatNumber(quote.marginPercent)}%`],
        ].map(([label, value]) => <div key={label} className="rounded-md bg-muted/40 p-3">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="mt-1 break-words font-semibold tabular-nums">{value}</dd>
        </div>)}
      </dl>
      {quote.belowCost === true && <p role="status" className="flex gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
        <TriangleAlert className="size-4 shrink-0" aria-hidden="true" /> Proposed revenue is below the estimated inventory cost.
      </p>}
      {quote.belowMinimum && <p className="text-sm text-warning">The proposed unit price is below the variant’s configured minimum.</p>}
      {quote.costReleased === null && <p className="text-sm text-warning">One or more selected batches lack a reliable cost. Gross profit and margin are unavailable.</p>}
      <p className="text-xs text-muted-foreground">{quote.taxMethod === "configured_rules" ? "Configured product tax rules applied." : "Manual VAT input applied."}
        {quote.serialEstimate ? " Cost is estimated from eligible serial batches. The actual serials selected at checkout determine the sale cost." : " Estimated cost follows earliest-expiry batch order after holds."}
      </p>
    </CardContent>
  </Card>;
}

export function ClearanceSimulator({ variantId, locationId, scopeKey, back, backLabel, canViewCost, canManagePromotions }: {
  variantId: number; locationId: number; scopeKey: string; back: string; backLabel: string; canViewCost: boolean; canManagePromotions: boolean;
}) {
  const [method, setMethod] = useState<ClearanceRequest["adjustment"]["type"]>("percentage");
  const variant = useQuery({
    queryKey: ["inventory-health-clearance-variant", scopeKey, variantId, locationId],
    queryFn: ({ signal }) => getVariantHealth(variantId, locationId, signal),
    enabled: canViewCost, retry: false,
  });
  const simulation = useMutation({ mutationFn: (input: ClearanceRequest) => previewClearance(input) });
  const quote = simulation.data;
  const promotionDiscount = quote && quote.listPrice > quote.unitPrice && !quote.belowMinimum && quote.belowCost === false
    ? Math.floor((quote.listPrice - quote.unitPrice) / quote.listPrice * 10_000) / 100 : 0;
  const selected = variant.data?.locations.find((location) => location.locationId === locationId);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const manualVat = String(data.get("vat") ?? "");
    simulation.mutate({
      variantId, locationId, quantity: Number(data.get("quantity")),
      adjustment: { type: method, value: Number(data.get("value")) },
      ...(manualVat !== "" ? { manualVatPercent: Number(manualVat) } : {}),
    });
  }

  return <div className="space-y-4">
    <Link to={back} className={buttonVariants({ variant: "ghost", size: "sm" })}><ArrowLeft aria-hidden="true" /> {backLabel}</Link>
    {!canViewCost ? <EmptyState title="Clearance simulation requires cost access" />
      : variant.isPending ? <Skeleton className="h-36" />
      : variant.isError ? <div role="alert"><EmptyState title="Could not load clearance stock"
        description={getErrorMessage(variant.error)} /></div>
      : !variant.data || !selected?.clearanceEligible ? <EmptyState title="Clearance unavailable" description="Choose a variant with available, reconciled stock at this location." />
      : <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        <Card>
          <CardHeader>
            <CardTitle>Clearance pricing simulator</CardTitle>
            <CardDescription>{variant.data.variantName} · {selected.locationName}</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="mb-3 text-sm">Available {healthQuantity(selected.available, variant.data.unitLabel)} · Current unit price {healthMoney(variant.data.sellingPrice, variant.data.currency)}</p>
            <form className="space-y-3" onSubmit={submit}>
              <label className="grid gap-1 text-sm font-medium">Expected sale quantity
                <Input type="number" name="quantity" required min={variant.data.soldByWeight ? 0.001 : 1}
                  max={Math.min(selected.available, 1_000_000)} step={variant.data.soldByWeight ? 0.001 : 1} defaultValue={1} />
              </label>
              <label className="grid gap-1 text-sm font-medium">Pricing method
                <select value={method} className={filterSelectClass} onChange={(event) => {
                  setMethod(adjustments.find((item) => item === event.target.value) ?? "percentage");
                  simulation.reset();
                }}>
                  <option value="percentage">Percentage discount</option>
                  <option value="price">Proposed unit price</option>
                  <option value="fixed">Fixed discount per unit</option>
                </select>
              </label>
              <label className="grid gap-1 text-sm font-medium">
                {method === "percentage" ? "Discount (%)" : method === "price" ? "Proposed unit price" : "Discount amount per unit"}
                <Input key={method} type="number" name="value" required min={0} step={0.01}
                  max={method === "percentage" ? 100 : Number(variant.data.sellingPrice)} defaultValue={method === "percentage" ? 10 : undefined} />
              </label>
              <label className="grid gap-1 text-sm font-medium">Manual VAT when no product tax applies (%)
                <Input type="number" name="vat" min={0} max={100} step={0.01} placeholder="0" />
              </label>
              <p className="text-xs text-muted-foreground">Estimates assume the entered quantity sells at this price before any additional promotions, fees, or operating costs.</p>
              <Button type="submit" disabled={simulation.isPending}><Calculator aria-hidden="true" />
                {simulation.isPending ? "Calculating…" : "Calculate scenario"}
              </Button>
              {simulation.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(simulation.error)}</p>}
            </form>
          </CardContent>
        </Card>
        {quote && <div className="space-y-3">
          <Quote quote={quote} />
          {canManagePromotions && promotionDiscount > 0 && <Link
            to={clearancePromotionLink(variantId, locationId, promotionDiscount)}
            className={buttonVariants({ variant: "outline" })}>Draft a {promotionDiscount}% promotion</Link>}
        </div>}
      </div>}
  </div>;
}
