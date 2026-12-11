import { useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { formatCurrency, formatDate } from "@/lib/format";
import { useLocationsQuery } from "@/features/locations/hooks/useLocations.js";
import { useDemandAnalytics } from "../hooks/useDemand.js";
import { StatusBadge } from "@/components/common/StatusBadge";

/**
 * Analytics tab (Phase 5). Potential demand (requests) and ACTUAL results
 * (stock received, units sold, revenue, cost, gross profit from the
 * cost_at_sale snapshot) are always shown side by side — never merged.
 * Profit figures follow the financial-report audience (demand.analytics.view).
 */

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function Bars({ data }: { data: { bucket: string; requests: number }[] }) {
  const max = Math.max(...data.map((d) => d.requests), 1);
  return (
    <ul className="space-y-1.5">
      {data.map((entry) => (
        <li key={entry.bucket} className="flex items-center gap-2 text-sm">
          <span className="w-24 shrink-0 text-xs text-muted-foreground">
            {formatDate(entry.bucket)}
          </span>
          <div className="h-4 min-w-0 flex-1 rounded bg-muted">
            <div
              className="h-4 rounded bg-primary/70"
              style={{ width: `${Math.round((entry.requests / max) * 100)}%` }}
            />
          </div>
          <span className="w-8 shrink-0 text-right tabular-nums">
            {entry.requests}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function DemandAnalyticsTab() {
  const [granularity, setGranularity] = useState<"week" | "month">("week");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [locationId, setLocationId] = useState<string>("all");

  const locations = useLocationsQuery();
  const query = useDemandAnalytics({
    granularity,
    ...(dateFrom && { dateFrom }),
    ...(dateTo && { dateTo }),
    ...(locationId !== "all" && { locationId: Number(locationId) }),
  });

  useEffect(() => {
    if (query.isError) {
      toast.add({
        type: "error",
        title: "Could not load demand analytics",
        description: getErrorMessage(query.error),
      });
    }
  }, [query.isError, query.error]);

  const data = query.data;
  const conversion = data?.conversion;
  const maxTimeline = useMemo(() => data?.timeline.length ?? 0, [data]);

  if (query.isPending) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (!data || maxTimeline === 0) {
    return (
      <p className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
        No demand recorded in this window yet.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {/* Filters */}
      <Card>
        <CardContent className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <div className="space-y-1.5">
            <Label>Granularity</Label>
            <Select
              value={granularity}
              onValueChange={(value) =>
                setGranularity(value as "week" | "month")
              }
            >
              <SelectTrigger className="lg:w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="week">Weekly</SelectItem>
                <SelectItem value="month">Monthly</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="analytics-from">From</Label>
            <Input
              id="analytics-from"
              type="date"
              value={dateFrom}
              onChange={(event) => setDateFrom(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="analytics-to">To</Label>
            <Input
              id="analytics-to"
              type="date"
              value={dateTo}
              onChange={(event) => setDateTo(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Location</Label>
            <Select value={locationId} onValueChange={(value) => setLocationId(value ?? "all")}>
              <SelectTrigger className="lg:w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All locations</SelectItem>
                {(locations.data ?? []).map((location) => (
                  <SelectItem key={location.id} value={String(location.id)}>
                    {location.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Volume stat row */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {[
          { label: "Requests", value: data.totals.requests },
          { label: "Products asked", value: data.totals.uniqueDemands },
          { label: "Unique customers", value: data.totals.uniqueCustomers },
          { label: "Units requested", value: data.totals.potentialQuantity },
          { label: "Confirmed interest", value: data.totals.confirmedInterest },
        ].map((card) => (
          <Card key={card.label}>
            <CardContent className="px-4 py-3">
              <p className="text-xs text-muted-foreground">{card.label}</p>
              <p className="text-2xl font-semibold tabular-nums">{card.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Demand → sales conversion: potential vs actual, never merged. */}
      <Card>
        <CardContent className="space-y-3">
          <p className="text-sm font-semibold">Demand → sales conversion</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              {
                label: "Introduced / approved",
                value: percent(conversion?.introducedRate ?? 0),
                hint: `${conversion?.introduced ?? 0} of ${conversion?.everApproved ?? 0} approved demands got stock`,
              },
              {
                label: "Request → purchase",
                value: percent(conversion?.requestToPurchaseRate ?? 0),
                hint: `${conversion?.customersWhoPurchased ?? 0} of ${conversion?.interestedCustomers ?? 0} interested customers bought`,
              },
              {
                label: "Sell-through",
                value: percent(conversion?.sellThroughRate ?? 0),
                hint: `${conversion?.unitsSold ?? 0} of ${conversion?.unitsReceived ?? 0} received units sold`,
              },
              {
                label: "Remaining stock",
                value: String(conversion?.remainingStock ?? 0),
                hint: "across all locations",
              },
            ].map((card) => (
              <div
                key={card.label}
                className="rounded-lg border border-border bg-muted/30 px-3 py-2"
              >
                <p className="text-xs text-muted-foreground">{card.label}</p>
                <p className="text-xl font-semibold tabular-nums">{card.value}</p>
                <p className="text-xs text-muted-foreground">{card.hint}</p>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: "Actual revenue", value: formatCurrency(conversion?.revenue ?? 0) },
              { label: "Actual cost", value: formatCurrency(conversion?.cost ?? 0) },
              {
                label: "Actual gross profit",
                value: formatCurrency(conversion?.grossProfit ?? 0),
              },
              {
                label: "Requests before introduction",
                value: String(conversion?.requestsBeforeIntroduction ?? 0),
              },
            ].map((card) => (
              <div key={card.label} className="px-1">
                <p className="text-xs text-muted-foreground">{card.label}</p>
                <p className="text-lg font-semibold tabular-nums">{card.value}</p>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Profit uses the real cost captured at each sale (cost_at_sale),
            refund-netted — it reconciles with your Finance P&L. Requests and
            interest are POTENTIAL, shown separately from sales.
          </p>
        </CardContent>
      </Card>

      {/* Per-product conversion table */}
      {(conversion?.perProduct.length ?? 0) > 0 ? (
        <Card>
          <CardContent className="space-y-2">
            <p className="text-sm font-semibold">Introduced products</p>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[640px] text-sm">
                <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left">Product</th>
                    <th className="px-3 py-2 text-right">Requests</th>
                    <th className="px-3 py-2 text-right">Received</th>
                    <th className="px-3 py-2 text-right">Sold</th>
                    <th className="px-3 py-2 text-right">Revenue</th>
                    <th className="px-3 py-2 text-right">Cost</th>
                    <th className="px-3 py-2 text-right">Gross profit</th>
                    <th className="px-3 py-2 text-right">Left</th>
                    <th className="px-3 py-2 text-right">Sell-through</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {conversion!.perProduct.map((product) => (
                    <tr key={product.demandId}>
                      <td className="px-3 py-2 font-medium">{product.productName}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{product.requests}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{product.unitsReceived}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{product.unitsSold}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatCurrency(product.revenue)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatCurrency(product.cost)}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-medium">{formatCurrency(product.grossProfit)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{product.remainingStock}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{percent(product.sellThroughRate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Most requested */}
        <Card>
          <CardContent className="space-y-2">
            <p className="text-sm font-semibold">Most requested products</p>
            <ul className="divide-y divide-border overflow-hidden rounded-lg border text-sm">
              {data.topProducts.map((product) => (
                <li
                  key={product.demandId}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <span className="min-w-0 truncate">{product.name}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <StatusBadge tone="primary" dot={false}>
                      {product.requests} req
                    </StatusBadge>
                    <span className="text-xs text-muted-foreground">
                      {product.quantity} units
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>

        {/* Timeline */}
        <Card>
          <CardContent className="space-y-2">
            <p className="text-sm font-semibold">
              Requests over time ({granularity === "week" ? "weekly" : "monthly"})
            </p>
            <Bars data={data.timeline.slice(-12)} />
          </CardContent>
        </Card>

        {/* By location */}
        <Card>
          <CardContent className="space-y-2">
            <p className="text-sm font-semibold">Demand by location</p>
            <ul className="divide-y divide-border overflow-hidden rounded-lg border text-sm">
              {data.byLocation.map((row) => (
                <li
                  key={row.locationId}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <span className="truncate">{row.locationName}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {row.requests} requests · {row.quantity} units
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>

        {/* Categories & brands */}
        <Card>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <p className="text-sm font-semibold">Most requested categories</p>
              <ul className="text-sm">
                {data.topCategories.map((row) => (
                  <li key={row.categoryId ?? "none"} className="flex justify-between gap-2">
                    <span className="truncate">{row.categoryName ?? "Uncategorized"}</span>
                    <span className="shrink-0 text-muted-foreground">{row.requests}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-semibold">Most requested brands</p>
              <ul className="text-sm">
                {data.topBrands.length === 0 ? (
                  <li className="text-muted-foreground">—</li>
                ) : (
                  data.topBrands.map((row) => (
                    <li key={row.brandId ?? "none"} className="flex justify-between gap-2">
                      <span className="truncate">{row.brandName ?? "No brand"}</span>
                      <span className="shrink-0 text-muted-foreground">{row.requests}</span>
                    </li>
                  ))
                )}
              </ul>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Workflow funnel */}
      <Card>
        <CardContent className="space-y-2">
          <p className="text-sm font-semibold">Workflow funnel (current states)</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: "New", value: data.workflow.new },
              { label: "Under review", value: data.workflow.underReview },
              { label: "Approved, not ordered", value: data.workflow.approvedNotOrdered },
              { label: "Ordered, not received", value: data.workflow.orderedNotReceived },
              { label: "Partially received", value: data.workflow.partiallyReceived },
              { label: "Available", value: data.workflow.available },
              { label: "Rejected", value: data.workflow.rejected },
              { label: "Dismissed", value: data.workflow.dismissed },
            ].map((card) => (
              <div
                key={card.label}
                className="rounded-lg border border-border bg-muted/30 px-3 py-2"
              >
                <p className="text-xs text-muted-foreground">{card.label}</p>
                <p className="text-xl font-semibold tabular-nums">{card.value}</p>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
