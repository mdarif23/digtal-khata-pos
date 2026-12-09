import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowRightLeft } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getStockBalancing } from "./inventoryOperations.api";
import { getErrorMessage } from "@/utils/getErrorMessage";
import type { LocationScope } from "./inventoryHealth.api";
import { healthQuantity } from "./inventoryHealth.presentation";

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
      <CardDescription>Move available stock to branches with less than {query.data.targetDays} days of demand covered. Quantities account for reservations, incoming stock, and open transfer drafts.</CardDescription>
    </CardHeader>
    <CardContent>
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
