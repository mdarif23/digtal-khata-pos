import { useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BatchTraceDialog } from "@/features/reports/components/BatchTraceDialog";
import { ChevronLeft, ChevronRight, CircleAlert } from "lucide-react";
import { Link } from "react-router";
import { EmptyState } from "@/components/common/EmptyState";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { filterSelectClass } from "./StockWorklist";
import { healthMoney, healthQuantity } from "./inventoryHealth.presentation";
import { getInventoryInsights, insightViews, type AbcBasis, type InsightData, type InsightFilters, type InsightView } from "./inventoryInsights.api";

const viewLabels: Record<InsightView, string> = {
  aging: "Aging", overstock: "Overstock", expiry: "Expiry risk", abc: "ABC analysis", score: "Health score", efficiency: "Efficiency",
};
const basisLabels: Record<AbcBasis, string> = { revenue: "Net sales", gross_profit: "Gross profit", cogs: "Cost of goods sold" };
const factorLabels: Record<string, string> = {
  deadStock: "Dead stock", slowStock: "Slow and at risk", overstock: "Overstock", expiry: "Expiry risk",
  availability: "Availability", turnover: "Turnover",
};
type SetParams = (values: Record<string, string | null>) => void;

function value(n: number | null, suffix = "") {
  return n === null ? "—" : `${formatNumber(n)}${suffix}`;
}

function Measures({ items }: { items: { label: string; value: string }[] }) {
  return <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
    {items.map((item) => <div key={item.label} className="min-w-0 rounded-lg border bg-card px-4 py-3">
      <dt className="text-xs text-muted-foreground">{item.label}</dt>
      <dd className="mt-1 break-words text-xl font-semibold tabular-nums">{item.value}</dd>
    </div>)}
  </dl>;
}

function InsightTable({ title, columns, rows, empty }: { title: string; columns: string[]; rows: { key: string | number; cells: ReactNode[] }[]; empty: string }) {
  return <div className="overflow-hidden rounded-lg border bg-card">
    <Table aria-label={title}>
      <TableHeader><TableRow className="bg-muted/40">
        {columns.map((column) => <TableHead key={column}>{column}</TableHead>)}
      </TableRow></TableHeader>
      <TableBody>
        {rows.map(({ key, cells }) => <TableRow key={key}>
          {cells.map((cell, index) => <TableCell key={columns[index]} className={index === 0 ? "min-w-36" : "tabular-nums"}>{cell}</TableCell>)}
        </TableRow>)}
        {!rows.length && <TableRow><TableCell colSpan={columns.length} className="p-6 text-center whitespace-normal text-muted-foreground">
          {empty}
        </TableCell></TableRow>}
      </TableBody>
    </Table>
  </div>;
}

function SignedDays({ days }: { days: number }) {
  return <StatusBadge tone={days < 0 ? "danger" : days <= 7 ? "warning" : "neutral"}>
    {days < 0 ? "Expired" : days === 0 ? "Expires today" : `In ${days} days`}
  </StatusBadge>;
}

function InsightResults({ data, canViewCost, link }: {
  data: InsightData; canViewCost: boolean; link: (variantId: number, locationId?: number) => string;
}) {
  const [batchId, setBatchId] = useState<number | null>(null);
  const cache = useQueryClient();
  const money = (amount: string | number | null) => healthMoney(amount === null ? null : String(amount), data.currency);
  const variant = (row: { variantId: number; variantName: string; locationId: number; locationName: string }) =>
    <><Link to={link(row.variantId, row.locationId)} className="font-medium text-primary hover:underline">{row.variantName}</Link>
      <div className="text-xs text-muted-foreground">{row.locationName}</div></>;

  switch (data.view) {
    case "aging": {
      const measure = (bucket: typeof data.buckets[number]) => canViewCost ? Number(bucket.knownCost ?? 0) : bucket.batches;
      const largest = Math.max(1, ...data.buckets.map(measure));
      return <>
        <Card>
          <CardHeader>
            <CardTitle>{canViewCost ? "Known cost by inventory age" : "Batches by inventory age"}</CardTitle>
            <CardDescription>Age starts on the matched receipt date. {data.rowsWithUnknownAge} stock records include units with unknown age.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {data.buckets.map((bucket) => <div key={bucket.label} className="grid grid-cols-[5rem_1fr_auto] items-center gap-3 text-sm">
              <span>{bucket.label === "Unknown" ? bucket.label : `${bucket.label} days`}</span>
              <div className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true"><div className={cn("h-full rounded-full", bucket.label === "Unknown" ? "bg-muted-foreground" : "bg-primary")}
                style={{ width: `${measure(bucket) * 100 / largest}%` }} /></div>
              <span className="font-medium tabular-nums">{canViewCost ? money(bucket.knownCost) : formatNumber(bucket.batches)}</span>
            </div>)}
          </CardContent>
        </Card>
        <InsightTable title="Inventory age by variant"
          columns={["Variant and location", "Oldest age", "Weighted average", "Units with known age", "Units with unknown age"]}
          empty="No remaining inventory for this scope."
          rows={data.rows.map((row) => ({ key: `${row.variantId}:${row.locationId}`, cells: [
            variant(row), value(row.oldestDays, " days"), value(row.averageDays, " days"),
            healthQuantity(row.knownQuantity, row.unitLabel), healthQuantity(row.unknownQuantity, row.unitLabel),
          ] }))} />
      </>;
    }
    case "overstock":
      return <>
        <p className="text-sm text-muted-foreground">Target stock uses {data.coverageDays} days of demand. Projected excess includes open purchase quantities and shipped inbound stock. {data.unavailableRows} records lack a reliable target.</p>
        <InsightTable title="Overstock and inactivity" columns={[
          "Variant and location", "Available", "Target", "Open PO", "In transit", "Current excess", "Projected excess", ...(canViewCost ? ["Known excess cost"] : []),
        ]} empty="No excess or inactivity to review for this scope." rows={data.rows.map((row) => ({
          key: `${row.variantId}:${row.locationId}`, cells: [
            variant(row), healthQuantity(row.available, row.unitLabel), row.inactivityReview ? "Review inactivity" : healthQuantity(row.target),
            healthQuantity(row.onOrder), healthQuantity(row.inTransit), healthQuantity(row.excess), healthQuantity(row.projectedExcess),
            ...(canViewCost ? [money(row.excessCost)] : []),
          ],
        }))} />
      </>;
    case "expiry":
      return <>
        {canViewCost && <Measures items={[
          { label: "Known expired cost", value: money(data.expiredCost) },
          { label: `Known cost expiring within ${data.expiryDays} days`, value: money(data.expiringCost) },
        ]} />}
        <p className="text-sm text-muted-foreground">Each branch shares demand across batches in expiry order after holds and reservations.
          Projected loss estimates the cost of unsold free stock. No loss has been posted by this report.</p>
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer font-medium text-foreground">How estimates and scores work</summary>
          <p className="mt-2">Daily demand averages gross sales on at least 15 reliable days out of the last 30 completed days.
            The forecast excludes today’s partial day and stops at the minimum shelf life for sale.
            A dash means no estimate is available. Reconstructed history limits confidence to medium.</p>
          <p className="mt-2">The score gives {100 - data.urgencyWeight}% weight to the predicted unsold share and {data.urgencyWeight}% to urgency.
            Urgency rises evenly from zero at 30 sellable days to full weight at zero days.
            The daily target includes free units in earlier batches. Revenue uses the current list price.</p>
        </details>
        {(data.unpricedBatches > 0 || data.transfersWithoutExpiry > 0) && <p className="text-sm text-warning">
          {data.unpricedBatches} risk batches lack unit cost. {data.transfersWithoutExpiry} transferred batches lack expiry evidence.
        </p>}
        {!data.rows.length && <p>No dated batches match this expiry window.</p>}
        {data.rows.map((row) => {
          const qty = (n: number | null) => healthQuantity(n, row.unitLabel);
          const score = row.riskScore;
          const level = score === null ? null : score >= 75 ? "Critical" : score >= 50 ? "High" : score >= 25 ? "Moderate" : "Low";
          return <article key={row.id} aria-label={row.batchNumber} className="space-y-3 rounded-lg border bg-card p-4 text-sm">
            <div className="flex flex-wrap justify-between gap-2">
              <div className="min-w-0 break-words">{variant(row)}
                <div className="mt-1 font-medium">
                  <button type="button" className="cursor-pointer text-primary underline underline-offset-2"
                    onClick={() => setBatchId(row.id)}>{row.batchNumber}</button> · {row.expiryDate}
                </div>
              </div>
              <div className="flex flex-wrap items-start gap-2">
                {row.blocked !== "Expired" && <SignedDays days={row.days} />}
                {row.blocked ? <StatusBadge tone={row.blocked === "Reserved" ? "neutral" : "danger"}>{row.blocked}</StatusBadge>
                  : score !== null && <StatusBadge tone={score >= 75 ? "danger" : score >= 50 ? "warning" : "neutral"}>{level} risk · {score}/100</StatusBadge>}
              </div>
            </div>
            <dl className="grid grid-cols-2 gap-3 border-y py-3 md:grid-cols-4">
              {[
                ["Remaining", qty(row.quantity)], ["Free to sell", qty(row.free)],
                ["Expected sales", qty(row.expected)], ["Estimated unsold", qty(row.unsold)],
                ...(canViewCost ? [["Known cost", money(row.knownCost)], ["Projected loss", money(row.projectedLoss)]] : []),
                ...(row.revenueAtRisk !== null ? [["Revenue at risk", money(row.revenueAtRisk)]] : []),
                ...(!row.blocked ? [["Sellable days", value(row.sellableDays)], ["Daily demand", qty(row.dailyDemand)],
                  ["Daily target", qty(row.requiredDaily)], ["Days of cover", value(row.coverageDays)]] : []),
              ].map(([label, amount]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="break-words font-semibold tabular-nums">{amount}</dd></div>)}
            </dl>
            {(row.quarantined > 0 || row.committed > 0) && <p>Quarantined {qty(row.quarantined)} · Reserved {qty(row.committed)}</p>}
            <p className="font-medium">{row.action}</p>
            {batchId === row.id && <BatchTraceDialog batchId={row.id} locationId={row.locationId}
              onClose={() => setBatchId(null)}
              onChange={() => void cache.invalidateQueries({ queryKey: ["inventory-health-insights"] })} />}
            {(row.onOrder > 0 || row.inTransit > 0) && <p className="rounded-md bg-muted p-2">
              This variant has {qty(row.onOrder)} on order and {qty(row.inTransit)} in transit at this branch.
              {row.unsold !== null && row.unsold > 0 && " Review delivery timing before reordering because current stock may go unsold."}
            </p>}
            {!row.blocked && <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">Forecast confidence · {row.confidence.replaceAll("_", " ")} · {row.eligibleDays}/30 reliable days</summary>
              <p className="mt-2">{row.stockoutDays} days with stockouts. {row.reasons.map((reason) => reason.replaceAll("_", " ")).join(", ")}.</p>
            </details>}
          </article>;
        })}
      </>;
    case "abc":
      return <>
        <p className="text-sm text-muted-foreground">{data.period.from} through {data.period.to} · {basisLabels[data.abcBasis]} · {money(data.positiveTotal)} in positive contributions. Equal contributions stay in the same class.</p>
        <p className="text-sm text-muted-foreground">Returns are attributed to their original sale. Cost-based rankings use the recorded sale-line costs and account for restocked returns.</p>
        <InsightTable title="ABC contribution" columns={["Item", "Class", "Contribution", "Share", "Cumulative share"]}
          empty="No sales or stock records for this scope and period." rows={data.rows.map((row) => ({ key: row.id, cells: [
            data.abcLevel === "variant" && row.hasStock ? <Link to={link(row.id)} className="font-medium text-primary hover:underline">{row.name}</Link> : row.name,
            <StatusBadge tone={row.abc === "A" ? "success" : row.abc === "B" ? "info" : "neutral"}>{row.abc}</StatusBadge>,
            money(row.contribution), value(row.share, "%"), value(row.cumulative, "%"),
          ] }))} />
      </>;
    case "score":
      return <>
        <Measures items={[
          { label: "Health score", value: data.score === null ? "Insufficient evidence" : `${data.score} / 100` },
          { label: "Measured score weight", value: `${data.measuredWeight}% of 100%` },
        ]} />
        <p className="text-sm text-muted-foreground">A score requires at least 70% measured weight. Available factors are weighted proportionally. Overstock uses {data.coverageDays} coverage days and expiry uses a {data.expiryDays}-day horizon.</p>
        <InsightTable title="Health score factors" columns={["Factor", "Weight", "Score", "Evidence", "What to review"]} empty=""
          rows={data.factors.map((factor) => ({ key: factor.key, cells: [
            factorLabels[factor.key] ?? factor.key, `${factor.weight}%`, value(factor.score, " / 100"),
            <span className="block min-w-48 whitespace-normal">{factor.evidence}{factor.coverage != null && ` Covers ${value(factor.coverage, "%")} of known available cost.`}</span>,
            <span className="block min-w-40 whitespace-normal">{factor.action}</span>,
          ] }))} />
      </>;
    case "efficiency": {
      const metrics = data.accounting.metrics;
      return <>
        <p className="text-sm text-muted-foreground">{data.period.from} through {data.period.to} · {data.period.days} complete calendar days</p>
        {metrics ? <>
          <Measures items={[
            { label: "Inventory turnover", value: value(metrics.turnover, "×") },
            { label: "Days inventory outstanding", value: value(metrics.dio, " days") },
            { label: "GMROI", value: value(metrics.gmroi, "×") },
            { label: "Average inventory at cost", value: money(metrics.average) },
          ]} />
          <p className="text-xs text-muted-foreground">Average inventory is estimated from the opening and closing book balances. Period COGS {money(metrics.cogs)} · Merchandise gross profit {money(metrics.grossProfit)}.</p>
        </> : <p className="rounded-md border bg-muted/40 p-3 text-sm">{data.accounting.reason}</p>}
        <p className="text-sm text-muted-foreground">Sell-through is shown per variant and location where opening units, supply, and sales reconcile. {data.excludedRows} records were excluded.</p>
        <InsightTable title="Verified sell-through" columns={["Variant and location", "Opening units", "Added supply", "Net sold", "Sell-through"]}
          empty="No stock records have enough reconciled evidence for this period." rows={data.rows.map((row) => ({
            key: `${row.variantId}:${row.locationId}`, cells: [
              variant(row), healthQuantity(row.opening, row.unitLabel), healthQuantity(row.additions, row.unitLabel),
              healthQuantity(row.netUnits, row.unitLabel), value(row.rate, "%"),
            ],
          }))} />
      </>;
    }
  }
}

export function InventoryInsights({ filters, scopeKey, enabled, bases, canViewCost, update, link }: {
  filters: InsightFilters; scopeKey: string; enabled: boolean; bases: AbcBasis[]; canViewCost: boolean;
  update: SetParams; link: (variantId: number, locationId?: number) => string;
}) {
  const [validation, setValidation] = useState("");
  const accessible = filters.view !== "abc" || bases.length > 0;
  const query = useQuery({
    queryKey: ["inventory-health-insights", scopeKey, filters],
    queryFn: ({ signal }) => getInventoryInsights(filters, signal),
    enabled: enabled && accessible, retry: false,
    placeholderData: (previous, prior) => prior?.queryKey[1] === scopeKey && previous?.view === filters.view ? previous : undefined,
  });
  const data = query.data;
  const change = (key: string, input: string) => update({ [key]: input || null, page: null });
  function applyInputs(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    if (filters.view === "abc") {
      const a = String(values.get("abcA"));
      const b = String(values.get("abcB"));
      if (Number(a) >= Number(b)) { setValidation("Class A cutoff must be below the class B cumulative cutoff."); return; }
      update({ abcA: a, abcB: b, page: null });
    } else if (filters.view === "aging") {
      const input = String(values.get("ageBreaks") ?? "").replace(/\s+/g, "");
      if (input && (!/^\d+(,\d+){0,7}$/.test(input) || !input.split(",").map(Number)
        .every((day, index, values) => day > (values[index - 1] ?? 0) && day <= 3650))) {
        setValidation("Enter up to eight increasing day cutoffs between 1 and 3650, separated by commas.");
        return;
      }
      update({ ageBreaks: input || null, page: null });
    } else {
      update({
        ...(values.has("coverageDays") ? { coverageDays: String(values.get("coverageDays")) } : {}),
        ...(values.has("annualTurns") ? { annualTurns: String(values.get("annualTurns")) || null } : {}),
        page: null,
      });
    }
    setValidation("");
  }

  return <div className="space-y-4">
    <nav aria-label="Inventory insight views" className="flex flex-wrap gap-1.5">
      {insightViews.filter((view) => view !== "abc" || bases.length > 0).map((view) => (
        <Button key={view} size="sm" variant={filters.view === view ? "secondary" : "ghost"}
          aria-pressed={filters.view === view} onClick={() => { setValidation(""); change("insight", view); }}>{viewLabels[view]}</Button>
      ))}
    </nav>
    {accessible && <div className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-3">
      <label className="grid gap-1 text-xs font-medium">Category<select className={filterSelectClass} value={filters.categoryId ?? ""}
        onChange={(event) => change("categoryId", event.target.value)}>
        <option value="">All categories</option>
        {filters.categoryId && !data?.categories.some((category) => category.id === filters.categoryId) &&
          <option value={filters.categoryId}>Selected category</option>}
        {data?.categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
      </select></label>
      {(filters.view === "abc" || filters.view === "efficiency" || filters.view === "score") &&
        <label className="grid gap-1 text-xs font-medium">Period<select className={filterSelectClass} value={filters.periodDays}
          onChange={(event) => change("periodDays", event.target.value)}>
          {[...new Set([7, 30, 60, 90, 180, 365, filters.periodDays])].sort((a, b) => a - b).map((days) =>
            <option key={days} value={days}>{days} days</option>)}
        </select></label>}
      {(filters.view === "expiry" || filters.view === "score") &&
        <label className="grid gap-1 text-xs font-medium">Expiry horizon<select className={filterSelectClass} value={filters.expiryDays}
          onChange={(event) => change("expiryDays", event.target.value)}>
          {[7, 15, 30, 60].map((days) => <option key={days} value={days}>{days} days</option>)}
        </select></label>}
      {filters.view === "expiry" && <label className="grid gap-1 text-xs font-medium">Urgency weight
        <select className={filterSelectClass} value={filters.urgencyWeight} onChange={(event) => change("urgencyWeight", event.target.value)}>
          {[15, 30, 50].map((weight) => <option key={weight} value={weight}>{weight}%</option>)}
        </select></label>}
      {filters.view === "abc" && <>
        <label className="grid gap-1 text-xs font-medium">Contribution<select className={filterSelectClass} value={filters.abcBasis}
          onChange={(event) => change("abcBasis", event.target.value)}>
          {bases.map((basis) => <option key={basis} value={basis}>{basisLabels[basis]}</option>)}
        </select></label>
        <label className="grid gap-1 text-xs font-medium">Group by<select className={filterSelectClass} value={filters.abcLevel}
          onChange={(event) => change("abcLevel", event.target.value)}>
          <option value="variant">Variant</option><option value="product">Product</option>
        </select></label>
      </>}
      {filters.view === "aging" && <form onSubmit={applyInputs} className="flex flex-wrap items-end gap-2" key={filters.ageBreaks ?? "default"}>
        <label className="grid gap-1 text-xs font-medium">Age band cutoffs (days)
          <Input name="ageBreaks" maxLength={50} defaultValue={filters.ageBreaks ?? ""} placeholder="30, 60, 90, 180, 365" />
        </label>
        <Button type="submit" variant="outline">Apply</Button>
      </form>}
      {(filters.view === "abc" || filters.view === "overstock" || filters.view === "score") &&
        <form onSubmit={applyInputs} className="flex flex-wrap items-end gap-2" key={`${filters.view}:${filters.abcA}:${filters.abcB}:${filters.coverageDays}:${filters.annualTurns}`}>
          {filters.view === "abc" ? <>
            <label className="grid gap-1 text-xs font-medium">A cutoff (%)<Input className="w-24" type="number" name="abcA" min={1} max={98} defaultValue={filters.abcA} required /></label>
            <label className="grid gap-1 text-xs font-medium">B cumulative cutoff (%)<Input className="w-24" type="number" name="abcB" min={2} max={99} defaultValue={filters.abcB} required /></label>
          </> : <>
            <label className="grid gap-1 text-xs font-medium">Coverage days<Input className="w-24" type="number" name="coverageDays" min={1} max={365} defaultValue={filters.coverageDays} required /></label>
            {filters.view === "score" && <label className="grid gap-1 text-xs font-medium">Annual turnover target<Input className="w-24" type="number" name="annualTurns" min={1} max={100} placeholder="Optional" defaultValue={filters.annualTurns} /></label>}
          </>}
          <Button type="submit" variant="outline">Apply</Button>
        </form>}
      {validation && <p role="alert" className="w-full text-sm text-destructive">{validation}</p>}
    </div>}
    {!accessible ? <EmptyState title="ABC analysis requires sales or financial access" /> :
      query.isPending || query.isPlaceholderData ? <Skeleton className="h-44" /> :
        query.isError ? <div role="alert"><EmptyState icon={CircleAlert} title="Could not load inventory insights"
          description={getErrorMessage(query.error)} action={<Button variant="outline" onClick={() => void query.refetch()}>Try again</Button>} /></div> :
          data && <>
            <InsightResults data={data} canViewCost={canViewCost} link={link} />
            {"total" in data && (data.total > data.limit || data.page > 1) && <div className="flex items-center justify-between text-sm">
              <p>{formatNumber(data.total)} records · Page {data.page} of {Math.max(1, Math.ceil(data.total / data.limit))}</p>
              <div className="flex gap-2">
                <Button variant="outline" size="icon" aria-label="Previous insights page" disabled={data.page <= 1}
                  onClick={() => update({ page: String(data.page - 1) })}><ChevronLeft aria-hidden="true" /></Button>
                <Button variant="outline" size="icon" aria-label="Next insights page" disabled={data.page * data.limit >= data.total}
                  onClick={() => update({ page: String(data.page + 1) })}><ChevronRight aria-hidden="true" /></Button>
              </div>
            </div>}
          </>}
  </div>;
}
