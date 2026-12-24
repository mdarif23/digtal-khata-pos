import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { costMetrics, getInventoryTrends, type SnapshotPoint, type TrendWindow } from "./inventoryMonitoring.api";
import { healthMoney, healthTimestamp, movementPresentation } from "./inventoryHealth.presentation";
import { movementStatuses, type LocationScope, type MovementStatus } from "./inventoryHealth.api";

type Metric = keyof typeof costMetrics | MovementStatus | "score" | "turnover";
const windows = ["30", "90", "180", "365"] as const;

function readMetric(point: SnapshotPoint, metric: Metric) {
  if (metric === "score" || metric === "turnover") return point[metric];
  if (metric in costMetrics) {
    const amount = point[metric as keyof typeof costMetrics];
    return amount === null ? null : Number(amount);
  }
  return point.counts?.[metric as MovementStatus] ?? null;
}

export function InventoryTrendPanel({ scopeKey, locationId, canViewCost, canViewTurnover, enabled }: {
  scopeKey: string; locationId: LocationScope; canViewCost: boolean; canViewTurnover: boolean; enabled: boolean;
}) {
  const [days, setDays] = useState<TrendWindow>("90");
  const [metric, setMetric] = useState<Metric>(canViewCost ? "inventoryValue" : "dead_stock");
  const query = useQuery({
    queryKey: ["inventory-health-monitor", scopeKey, "trends", locationId, days],
    queryFn: ({ signal }) => getInventoryTrends(locationId, days, signal), enabled, retry: false,
  });
  const items: { value: Metric; label: string }[] = [
    ...movementStatuses.map((status) => ({ value: status, label: movementPresentation[status].label + " rows" })),
    ...(canViewCost ? Object.entries(costMetrics).map(([value, label]) => ({ value: value as keyof typeof costMetrics, label })) : []),
    ...(canViewCost ? [{ value: "score" as const, label: "Health score" }] : []),
    ...(canViewTurnover ? [{ value: "turnover" as const, label: "30-day inventory turnover" }] : []),
  ];
  const selected = items.find((item) => item.value === metric) ?? items[0]!;
  const points = (query.data?.points ?? []).map((point) => ({ ...point, value: readMetric(point, selected.value) }));
  const measured = points.filter((point) => point.value !== null);
  function format(value: number | null) {
    if (value === null) return "Unavailable";
    if (selected.value in costMetrics) return healthMoney(String(value), query.data?.currency ?? "BDT");
    if (selected.value === "turnover") return `${value.toFixed(2)}×`;
    if (selected.value === "score") return `${value}/100`;
    return new Intl.NumberFormat().format(value);
  }

  return <Card>
    <CardHeader>
      <CardTitle>Inventory trends</CardTitle>
      <CardDescription>One live snapshot per business-local day. Dates without a capture or sufficient evidence appear as gaps.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1 text-sm">Metric
          <select className="rounded-md border bg-background p-2" value={selected.value}
            onChange={(event) => {
              const item = items.find(({ value }) => event.target.value === value);
              if (item) setMetric(item.value);
            }}>
            {items.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">Date range
          <select className="rounded-md border bg-background p-2" value={days}
            onChange={(event) => {
              const value = windows.find((option) => option === event.target.value);
              if (value) setDays(value);
            }}>
            {windows.map((value) => <option key={value} value={value}>Last {value} days</option>)}
          </select>
        </label>
      </div>
      {query.isPending ? <p role="status" className="text-sm">Loading historical snapshots…</p>
        : query.isError ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(query.error)}</p>
        : measured.length === 0 ? <p className="text-sm text-muted-foreground">No measured values for this metric and scope in the selected range.</p>
        : <>
          <div className="h-72 min-w-0" aria-label={selected.label + " trend"}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={points} accessibilityLayer>
                <CartesianGrid vertical={false} opacity={0.25} />
                <XAxis dataKey="day" tickFormatter={(day: string) => day.slice(5)} minTickGap={30} />
                <YAxis width={64} domain={selected.value === "score" ? [0, 100] : ["auto", "auto"]} />
                <Tooltip formatter={(value) => format(typeof value === "number" ? value : null)} />
                <Line type="linear" dataKey="value" name={selected.label} stroke="var(--primary)" strokeWidth={2}
                  dot={{ r: 2 }} connectNulls={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
          {locationId === "all" && new Set(measured.map((point) => point.locationCount)).size > 1 &&
            <p className="text-sm text-muted-foreground">The number of branches included changed during this period.</p>}
          {selected.value in costMetrics && measured.some((point) => point.partialCosts) &&
            <p className="text-sm text-muted-foreground">Some captures have incomplete cost or expiry evidence. Values include only measured stock.</p>}
          <details className="text-sm">
            <summary className="cursor-pointer font-medium">Recent snapshot values</summary>
            <table className="mt-2 w-full text-left">
              <thead><tr><th className="py-1">Captured</th><th className="py-1">{selected.label}</th>
                {locationId === "all" && <th className="py-1">Branches</th>}</tr></thead>
              <tbody>{measured.slice(-14).reverse().map((point) => <tr key={point.day} className="border-t">
                <td className="py-1">{point.capturedAt ? healthTimestamp(point.capturedAt, query.data.timezone) : point.day}</td>
                <td className="py-1 tabular-nums">{format(point.value)}</td>
                {locationId === "all" && <td className="py-1 tabular-nums">{point.locationCount}</td>}
              </tr>)}</tbody>
            </table>
          </details>
        </>}
    </CardContent>
  </Card>;
}
