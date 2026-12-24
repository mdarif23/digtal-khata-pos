import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowRightLeft } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getStockBalancing } from "./inventoryOperations.api";
import { getErrorMessage } from "@/utils/getErrorMessage";
import type { LocationScope } from "./inventoryHealth.api";
import { healthQuantity } from "./inventoryHealth.presentation";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export function StockBalancing({ scopeKey, locationId, enabled }: {
  scopeKey: string; locationId: LocationScope; enabled: boolean;
}) {
  const query = useQuery({
    queryKey: ["inventory-health-stock-balancing", scopeKey, locationId],
    queryFn: ({ signal }) => getStockBalancing(locationId, signal),
    enabled,
  });
  if (!enabled || query.isPending) return <p role="status" className="text-sm text-muted-foreground">Loading stock balancing…</p>;
  if (query.isError) return <p role="alert" className="text-sm text-destructive">{getErrorMessage(query.error)}</p>;
  return <Card>
    <CardHeader>
      <CardTitle>Branch transfer suggestions</CardTitle>
      <CardDescription>Review available stock for branches below {query.data.targetDays} days of demand. The screening view accounts for reservations and confirmed, dated supply within that window.</CardDescription>
    </CardHeader>
    <CardContent>
      {!!query.data.matrix?.length && <details className="mb-4 rounded-md border p-3 text-sm">
        <summary className="cursor-pointer font-medium">Inventory by product and location</summary>
        {(query.data.matrixTotal ?? 0) > query.data.matrix.length && <p className="mt-2 text-muted-foreground">Showing the first {query.data.matrix.length} of {query.data.matrixTotal} rows by stock imbalance.</p>}
        <Table>
          <TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Location</TableHead><TableHead>Available</TableHead>
            <TableHead>Coverage</TableHead><TableHead>Shortage</TableHead><TableHead>Surplus</TableHead></TableRow></TableHeader>
          <TableBody>{query.data.matrix.map((row) => <TableRow key={`${row.variantId}:${row.locationId}`}>
            <TableCell><Link className="underline" to={`/inventory-intelligence/variants/${row.variantId}?branch=${row.locationId}&planning=1`}>{row.variantName}</Link></TableCell>
            <TableCell>{row.locationName}</TableCell><TableCell>{healthQuantity(row.available, row.unitLabel)}</TableCell>
            <TableCell>{row.coverageDays === null ? "—" : `${row.coverageDays.toFixed(1)} days`}</TableCell>
            <TableCell>{healthQuantity(row.shortage, row.unitLabel)}</TableCell><TableCell>{healthQuantity(row.surplus, row.unitLabel)}</TableCell>
          </TableRow>)}</TableBody>
        </Table>
      </details>}
      {query.data.proposals.length === 0 ? <p className="text-sm text-muted-foreground">No matching surplus and shortage across accessible active locations.</p>
        : <ul className="divide-y">
          {query.data.proposals.map((row) => {
            const units = (quantity: number) => healthQuantity(quantity, row.unitLabel);
            const params = new URLSearchParams({
              fromLocationId: String(row.fromId), toLocationId: String(row.toId),
              variantId: String(row.variantId), quantity: String(row.quantity),
            });
            return <li key={`${row.variantId}:${row.fromId}:${row.toId}`} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div>
                <p className="font-medium">{row.variantName} · {units(row.quantity)}</p>
                <p className="text-sm">{row.fromName} → {row.toName}</p>
                <p className="text-xs text-muted-foreground">
                  Source free {units(row.sourceFree)} · Destination free {units(row.destinationFree)} · Destination incoming {units(row.destinationIncoming)} · Destination net sales {units(row.destinationDailySales)}/day
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Link to={`/inventory-intelligence/variants/${row.variantId}?branch=${row.toId}&source=${row.fromId}&planning=1`}
                  className={buttonVariants({ variant: "outline", size: "sm" })}>Check forecast-based transfer</Link>
                <Link to={`/transfers?${params}`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  <ArrowRightLeft aria-hidden="true" /> Review transfer
                </Link>
              </div>
            </li>;
          })}
        </ul>}
    </CardContent>
  </Card>;
}
