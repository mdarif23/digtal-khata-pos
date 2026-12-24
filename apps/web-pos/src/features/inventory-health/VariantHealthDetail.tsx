import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePermissions } from "@/hooks/usePermissions";
import { formatNumber } from "@/lib/format";
import type { VariantHealth } from "./inventoryHealth.api";
import { healthMoney, healthQuantity, healthTimestamp, movementPresentation } from "./inventoryHealth.presentation";

export function VariantHealthDetail({ data, simulateLink }: { data: VariantHealth; simulateLink: (variantId: number, locationId: number) => string }) {
  const { hasPermission } = usePermissions();
  const quantity = (value: number | null) => healthQuantity(value, data.unitLabel);
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-3 rounded-lg border bg-card p-4 text-sm sm:grid-cols-4">
        {[
          ["SKU", data.sku], ["Barcode", data.barcode],
          ["Category", data.categoryName], ["Brand", data.brandName],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 break-words font-medium">{value || "—"}</dd>
          </div>
        ))}
      </dl>
      {data.locations.map((location) => {
        const batches = data.batches.filter((batch) => batch.locationId === location.locationId);
        const totalBatches = batches[0]?.totalBatches ?? 0;
        const movement = movementPresentation[location.classification];
        return (
          <Card key={location.locationId} className="gap-4">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{location.locationName}</CardTitle>
                <StatusBadge tone={movement.tone}>{movement.label}</StatusBadge>
              </div>
              <CardDescription>{location.reason}</CardDescription>
              <Link to={`/inventory-intelligence/variants/${data.variantId}?branch=${location.locationId}`}
                className={`${buttonVariants({ variant: "outline", size: "sm" })} mt-1 w-fit`}>View demand forecast</Link>
              {hasPermission("purchases.view") && hasPermission("reports.inventory.view") && <Link
                to={`/inventory-intelligence/purchase-planning?variant=${data.variantId}&branch=${location.locationId}`}
                className={`${buttonVariants({ variant: "outline", size: "sm" })} mt-1 w-fit`}>Compare suppliers</Link>}
              {data.canViewCost && location.clearanceEligible && <Link
                to={simulateLink(data.variantId, location.locationId)}
                className={`${buttonVariants({ variant: "outline", size: "sm" })} mt-1 w-fit`}>
                <Calculator aria-hidden="true" /> Simulate clearance
              </Link>}
            </CardHeader>
            <CardContent className="space-y-5">
              <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {[
                  ["On hand", quantity(location.onHand)], ["Available", quantity(location.available)],
                  ["Reserved online", quantity(location.onlineReserved)], ["Card checkout holds", quantity(location.cardReserved)],
                  ["Expired", quantity(location.expired)],
                  ...(location.valuation ? [
                    ["Known inventory cost", healthMoney(location.valuation.knownInventoryCost, data.currency)],
                    ["Known available cost", healthMoney(location.valuation.applicableKnownCost, data.currency)],
                    ...(location.classification === "dead_stock"
                      ? [["Dead stock capital", healthMoney(location.valuation.deadStockCapital, data.currency)]] : []),
                  ] : []),
                ].map(([label, value]) => (
                  <div key={label} className="rounded-md bg-muted/40 px-3 py-2">
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="mt-1 break-words font-semibold tabular-nums">{value}</dd>
                  </div>
                ))}
              </dl>
              {(location.dataQuality.stockMismatch || location.dataQuality.incompleteSales || location.dataQuality.unpricedQuantity > 0) && (
                <ul className="list-disc space-y-1 rounded-md border border-warning/40 bg-warning/5 px-6 py-3 text-sm">
                  {location.dataQuality.stockMismatch && <li>Check the on-hand balance, batch quantities, and reservations.</li>}
                  {location.dataQuality.incompleteSales && <li>Some sales lack reliable timing or refund information.</li>}
                  {location.dataQuality.unpricedQuantity > 0 && <li>{quantity(location.dataQuality.unpricedQuantity)} missing cost coverage.</li>}
                </ul>
              )}
              <div className="grid gap-4 lg:grid-cols-2">
                <section className="rounded-lg border p-4">
                  <h2 className="mb-3 text-sm font-semibold">Sales activity</h2>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                    {[
                      ["Last retained sale", location.lastSoldAt ? healthTimestamp(location.lastSoldAt, data.timezone) : "No retained sale"],
                      [`Net units · ${location.rules.lookbackDays} days`, location.dataQuality.incompleteSales ? "Incomplete history" : quantity(location.netSalesQuantity)],
                      ["Observed days", location.observationDays ?? "—"],
                      ["Average units per day", location.averageDailySales === null ? "—" : quantity(location.averageDailySales)],
                      ["Days of coverage", location.coverageDays === null
                        ? (location.averageDailySales === 0 ? "No recent sales" : "Insufficient data") : formatNumber(location.coverageDays)],
                    ].map(([label, value]) => <div key={label}>
                      <dt className="text-xs text-muted-foreground">{label}</dt>
                      <dd className="font-medium tabular-nums">{value}</dd>
                    </div>)}
                  </dl>
                </section>
                <section className="rounded-lg border p-4">
                  <h2 className="mb-3 text-sm font-semibold">Movement thresholds</h2>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                    {[
                      ["Slow moving", location.rules.slowDays], ["At risk", location.rules.atRiskDays],
                      ["Dead stock", location.rules.deadDays], ["New stock grace period", location.rules.newDays],
                      ["Never-sold evaluation", location.rules.neverSoldDays],
                    ].map(([label, value]) => <div key={label}>
                      <dt className="text-xs text-muted-foreground">{label}</dt>
                      <dd className="font-medium tabular-nums">{value} days</dd>
                    </div>)}
                  </dl>
                </section>
              </div>
              <section>
                <h2 className="mb-2 text-sm font-semibold">Remaining batches</h2>
                {batches.length ? (
                  <div className="overflow-hidden rounded-md border">
                    <Table aria-label={`Remaining batches at ${location.locationName}`}>
                      <TableHeader><TableRow className="bg-muted/40">
                        <TableHead>Batch</TableHead><TableHead>Expiry</TableHead>
                        <TableHead className="text-right">Remaining</TableHead>
                        {data.canViewCost && <TableHead className="text-right">Landed unit cost</TableHead>}
                      </TableRow></TableHeader>
                      <TableBody>
                        {batches.map((batch) => <TableRow key={batch.id}>
                          <TableCell>{batch.batchNumber}</TableCell>
                          <TableCell>{batch.expiryDate ?? "—"}</TableCell>
                          <TableCell className="text-right tabular-nums">{quantity(batch.remainingQuantity)}</TableCell>
                          {data.canViewCost && <TableCell className="text-right tabular-nums">{healthMoney(batch.unitCost, data.currency)}</TableCell>}
                        </TableRow>)}
                      </TableBody>
                    </Table>
                    {totalBatches > batches.length && <p className="border-t px-3 py-2 text-xs text-muted-foreground">
                      Showing {batches.length} of {totalBatches} batches, ordered by earliest expiry.
                    </p>}
                  </div>
                ) : <p className="text-sm text-muted-foreground">No remaining batch records for this location.</p>}
              </section>
            </CardContent>
          </Card>
        );
      })}
      <p className="text-xs text-muted-foreground">As of {healthTimestamp(data.asOf, data.timezone)} · {data.timezone}</p>
    </div>
  );
}
import { Link } from "react-router";
import { Calculator } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
