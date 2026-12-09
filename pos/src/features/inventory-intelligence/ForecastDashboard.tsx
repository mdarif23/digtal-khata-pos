import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Activity, ArrowUpRight, ChevronLeft, ChevronRight, ClipboardList, PackageSearch, RefreshCw, Search, TriangleAlert } from "lucide-react";
import { Link, type SetURLSearchParams } from "react-router";
import { EmptyState } from "@/components/common/EmptyState";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getStockWorklist, movementStatuses, type LocationScope, type StockFilters } from "@/features/inventory-health/inventoryHealth.api";
import { healthQuantity, movementPresentation } from "@/features/inventory-health/inventoryHealth.presentation";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { ForecastExportButton } from "./ForecastExportButton";
import { ForecastJobMonitor } from "./ForecastJobMonitor";
import { getForecastRows, type ForecastOptions, type ForecastRow } from "./inventoryIntelligence.api";
import { purchasePlannerPath } from "./purchasePlanning.api";
import {
  confidenceLabels, dateLabel, intelligencePath, orderForecastRows, positiveId, recommendationLabels,
  riskFor, riskLabels, riskTimeline, withSearch, type ForecastSort, type Risk,
} from "./inventoryIntelligence.presentation";

const pageSize = 25;
export const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm shadow-xs focus-visible:outline-2 focus-visible:outline-ring";

export interface DashboardContext {
  params: URLSearchParams;
  setParams: SetURLSearchParams;
  locationId: LocationScope;
  options: ForecastOptions;
  canPlan: boolean;
  scopeKey: string;
  controls: ReactNode;
}

const sortLabels: Record<ForecastSort, string> = {
  stockout: "Earliest stockout", demand: "Highest forecast demand", coverage: "Lowest stock cover", name: "Name",
};

function ForecastMetrics({ rows, horizon, risk, onFilter, canPlan }: {
  rows: ForecastRow[]; horizon: number; risk: string; onFilter: (value: string) => void; canPlan: boolean;
}) {
  const timeline = riskTimeline(rows, horizon);
  const unassessed = rows.filter((row) => riskFor(row) === "unknown").length;
  const urgent = rows.filter(({ plan }) => plan?.recommendation.status === "order_now").length;
  const atRisk = timeline.reduce((sum, item) => sum + item.count, 0);
  const lowConfidence = rows.filter(({ forecast }) => forecast && forecast.confidence.level !== "medium").length;
  return <>
    <div className={`grid grid-cols-2 gap-3 ${canPlan ? "sm:grid-cols-3" : ""}`}>
      {[
        { label: "Stockout risk", value: atRisk, icon: TriangleAlert, tone: "text-destructive bg-destructive/10" },
        ...(canPlan ? [{ label: "Order now", value: urgent, icon: ClipboardList, tone: "text-warning bg-warning/10" }] : []),
        { label: "Low confidence or insufficient data", value: lowConfidence, icon: Activity, tone: "text-info bg-info/10" },
      ].map(({ label, value, icon: Icon, tone }, index) =>
        <Card key={label} className={`flex flex-row items-center gap-3 px-3 py-3 shadow-none sm:px-4 ${index === 2 ? "col-span-2 sm:col-span-1" : ""}`}>
          <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${tone}`}><Icon size={17} aria-hidden="true" /></span>
          <div><p className="text-xs font-medium text-muted-foreground">{label}</p><p className="text-2xl font-semibold tabular-nums">{value}</p></div>
        </Card>)}
    </div>
    <Card className="gap-3 p-4 shadow-none">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Stockout timeline</h2>
        <p className="text-xs text-muted-foreground">Variants by location on this page · {unassessed} unassessed</p>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:flex">
        {timeline.map(({ key, label, count }) =>
          <button type="button" key={key} aria-pressed={risk === key} onClick={() => onFilter(risk === key ? "" : key)}
            className={`min-w-0 flex-1 rounded-md border px-3 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring ${risk === key ? "border-primary bg-primary/5" : "border-border"}`}>
            <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              {label}<span className="font-semibold tabular-nums text-foreground">{count}</span>
            </span>
            <span className="mt-2 block h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
              <span className={`block h-full rounded-full ${key === "now" || key === "next3" ? "bg-destructive" : "bg-warning"}`}
                style={{ width: `${rows.length ? count / rows.length * 100 : 0}%` }} />
            </span>
          </button>)}
      </div>
    </Card>
  </>;
}

export function ForecastDashboard({ params, setParams, locationId, options, canPlan, scopeKey, controls }: DashboardContext) {
  const page = positiveId(params.get("page")) ?? 1;
  const search = params.get("search")?.trim().slice(0, 100);
  const categoryId = positiveId(params.get("categoryId"));
  const brandId = positiveId(params.get("brandId"));
  const movement = movementStatuses.find((item) => item === params.get("movement"));
  const risk = (Object.keys(riskLabels) as Risk[]).find((item) => item === params.get("risk")) ?? "";
  const confidence = Object.keys(confidenceLabels).find((item) => item === params.get("confidence")) ?? "";
  const recommendation = canPlan ? Object.keys(recommendationLabels).find((item) => item === params.get("recommendation")) ?? "" : "";
  const sort = (Object.keys(sortLabels) as ForecastSort[]).find((item) => item === params.get("sort")) ?? "stockout";
  const filters: StockFilters = {
    locationId, sort: "name", direction: "asc",
    ...(search ? { search } : {}), ...(categoryId ? { categoryId } : {}), ...(brandId ? { brandId } : {}),
    ...(movement ? { classification: movement } : {}),
  };
  const catalog = useQuery({
    queryKey: ["inventory-intelligence", scopeKey, "catalog", filters, page],
    queryFn: ({ signal }) => getStockWorklist(filters, page, pageSize, signal),
    retry: false, staleTime: 30_000,
  });
  const rows = catalog.data?.rows ?? [];
  const forecast = useQuery({
    queryKey: ["inventory-intelligence", scopeKey, "forecast", options, canPlan, rows],
    queryFn: ({ signal }) => getForecastRows(rows, options, canPlan, signal),
    enabled: rows.length > 0, retry: false, staleTime: 60_000,
  });
  const results = forecast.data ?? [];
  const visible = orderForecastRows(results.filter((row) => (!risk || riskFor(row) === risk) &&
    (!confidence || confidence === row.forecast?.confidence.level) &&
    (!recommendation || recommendation === row.plan?.recommendation.status)), sort);
  const pending = catalog.isFetching || forecast.isFetching;
  const monitoring = params.get("monitor") === "1";
  const failed = results.filter((row) => row.failed).length;
  const pages = Math.max(1, Math.ceil((catalog.data?.total ?? 0) / pageSize));

  function change(values: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  }

  function detailLink(row: ForecastRow) {
    const next = new URLSearchParams(params);
    next.set("branch", String(row.stock.locationId));
    return withSearch(`${intelligencePath}/variants/${row.stock.variantId}`, next);
  }

  async function refresh() {
    await catalog.refetch();
    if (rows.length) await forecast.refetch();
  }

  return <>
    <PageHeader title="Inventory Intelligence"
      description="Review forecast demand, stockout risks and suggested replenishment by location."
      actions={<>
        <Button variant="outline" aria-expanded={monitoring} onClick={() => change({ monitor: monitoring ? null : "1" })}>
          {monitoring ? "Hide jobs and alerts" : "Jobs and alerts"}
        </Button>
        <Button variant="outline" onClick={() => void refresh()} disabled={pending}><RefreshCw aria-hidden="true" /> Refresh</Button>
        <ForecastExportButton key={`${scopeKey}:${params}`} rows={visible} horizon={options.horizon} filters={filters} pending={pending} />
      </>} />
    <nav aria-label="Inventory views" className="flex flex-wrap gap-1 border-b">
      <span aria-current="page" className="border-b-2 border-primary px-3 py-2 text-sm font-medium text-primary">Forecasts & stockout risks</span>
      <Link to={withSearch("/inventory-health", new URLSearchParams(locationId === "all" ? {} : { locationId: String(locationId) }))}
        className={buttonVariants({ variant: "ghost", size: "sm" })}>Inventory Health <ArrowUpRight aria-hidden="true" /></Link>
      {canPlan && <Link to={withSearch(purchasePlannerPath, new URLSearchParams(locationId === "all" ? {} : { branch: String(locationId) }))}
        className={buttonVariants({ variant: "ghost", size: "sm" })}>Purchase Planning <ArrowUpRight aria-hidden="true" /></Link>}
    </nav>
    {controls}
    {monitoring && (locationId === "all" ? <p className="text-sm text-muted-foreground">Select a location to review its forecast jobs and alerts.</p> :
      <ForecastJobMonitor key={`${scopeKey}:${locationId}`} locationId={locationId} scopeKey={scopeKey} />)}
    {catalog.isError ? <EmptyState title="Could not load the stock catalog" description={getErrorMessage(catalog.error)}
      action={<Button variant="outline" onClick={() => void catalog.refetch()}>Retry</Button>} /> : <>
      {!canPlan && <p className="text-sm text-muted-foreground">Stockout projections and order quantities require purchase viewing access.</p>}
      {results.length > 0 && <ForecastMetrics rows={results} horizon={options.horizon} risk={risk} canPlan={canPlan} onFilter={(next) => change({ risk: next })} />}
      <Card className="gap-0 overflow-hidden py-0 shadow-none">
        <div className="space-y-3 border-b p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold">Variant forecasts</h2>
            {catalog.data && <p className="text-xs text-muted-foreground">{catalog.data.total} catalog rows · Page {page} of {pages}</p>}
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <form className="flex gap-2 lg:col-span-2" onSubmit={(event) => {
              event.preventDefault();
              change({ search: String(new FormData(event.currentTarget).get("search") ?? "").trim(), page: null });
            }}>
              <Input key={search ?? ""} name="search" type="search" aria-label="Search variants" placeholder="Product, SKU or barcode" defaultValue={search} maxLength={100} />
              <Button variant="outline" size="icon" type="submit" aria-label="Search"><Search aria-hidden="true" /></Button>
            </form>
            <select aria-label="Category" className={selectClass} value={categoryId ?? ""} onChange={(event) => change({ categoryId: event.target.value, page: null })}>
              <option value="">All categories</option>
              {categoryId && !catalog.data?.categories.some(({ id }) => id === categoryId) && <option value={categoryId}>Selected category</option>}
              {catalog.data?.categories.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
            <select aria-label="Brand" className={selectClass} value={brandId ?? ""} onChange={(event) => change({ brandId: event.target.value, page: null })}>
              <option value="">All brands</option>
              {brandId && !catalog.data?.brands.some(({ id }) => id === brandId) && <option value={brandId}>Selected brand</option>}
              {catalog.data?.brands.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
            </select>
            <select aria-label="Inventory health" className={selectClass} value={movement ?? ""} onChange={(event) => change({ movement: event.target.value, page: null })}>
              <option value="">All stock health statuses</option>
              {movementStatuses.map((item) => <option value={item} key={item}>{movementPresentation[item].label}</option>)}
            </select>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <select aria-label="Stockout risk on this page" className={selectClass} value={risk} onChange={(event) => change({ risk: event.target.value })}>
              <option value="">Any stockout risk</option>
              {Object.entries(riskLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
            <select aria-label="Confidence on this page" className={selectClass} value={confidence} onChange={(event) => change({ confidence: event.target.value })}>
              <option value="">Any confidence</option>
              {Object.entries(confidenceLabels).map(([key, item]) => <option value={key} key={key}>{item.label}</option>)}
            </select>
            {canPlan && <select aria-label="Replenishment status on this page" className={selectClass} value={recommendation} onChange={(event) => change({ recommendation: event.target.value })}>
              <option value="">Any order status</option>
              {Object.entries(recommendationLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>}
            <select aria-label="Sort forecast page" className={selectClass} value={sort} onChange={(event) => change({ sort: event.target.value })}>
              {Object.entries(sortLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
            {(search || categoryId || brandId || movement || risk || confidence || recommendation) &&
              <Button variant="ghost" onClick={() => change(Object.fromEntries(
                ["search", "categoryId", "brandId", "movement", "risk", "confidence", "recommendation", "page"].map((key) => [key, null]),
              ))}>Clear filters</Button>}
          </div>
          <p className="text-xs text-muted-foreground">Search, category, brand and stock health filter the catalog. Forecast filters and sorting apply to this page.</p>
        </div>
        {failed > 0 && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2 text-sm">
          <span>Forecasts could not load for {failed} {failed === 1 ? "row" : "rows"}.</span>
          <Button variant="outline" size="sm" onClick={() => void forecast.refetch()} disabled={pending}>Retry forecasts</Button>
        </div>}
        {catalog.isPending || (rows.length > 0 && forecast.isPending) ? <div role="status" aria-label="Loading variant forecasts" className="space-y-2 p-4">
          {[0, 1, 2, 3].map((item) => <Skeleton key={item} className="h-9 w-full" />)}
        </div> : visible.length === 0 ?
          <EmptyState icon={PackageSearch} title="No matching variants on this page" description="Change the filters or check another catalog page." /> :
          <ForecastTable rows={visible} horizon={options.horizon} canPlan={canPlan} detailLink={detailLink} />}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-xs text-muted-foreground">
          <span>{visible.length} shown{results.length > visible.length ? ` of ${results.length} on this page` : ""}</span>
          <div className="flex items-center gap-2">
            <Button aria-label="Previous page" variant="outline" size="icon-sm" disabled={page <= 1 || catalog.isFetching}
              onClick={() => change({ page: String(page - 1) })}><ChevronLeft aria-hidden="true" /></Button>
            <span>{page} / {pages}</span>
            <Button aria-label="Next page" variant="outline" size="icon-sm" disabled={page >= pages || catalog.isFetching}
              onClick={() => change({ page: String(page + 1) })}><ChevronRight aria-hidden="true" /></Button>
          </div>
        </div>
      </Card>
    </>}
  </>;
}

function ForecastTable({ rows, horizon, canPlan, detailLink }: {
  rows: ForecastRow[]; horizon: number; canPlan: boolean; detailLink: (row: ForecastRow) => string;
}) {
  return <Table className="min-w-[680px]" scrollLabel="Scrollable variant forecast table">
    <TableHeader><TableRow className="bg-muted/30">
      <TableHead className="px-4">Variant</TableHead><TableHead>Stockout</TableHead><TableHead>Available</TableHead><TableHead>{horizon}-day demand</TableHead>
      <TableHead>Confidence</TableHead>{canPlan && <TableHead>Order quantity</TableHead>}
    </TableRow></TableHeader>
    <TableBody>{rows.map((row) => {
      const { stock, plan, forecast, failed } = row;
      const risk = riskFor(row);
      const confidence = forecast ? confidenceLabels[forecast.confidence.level] : null;
      return <TableRow key={`${stock.locationId}:${stock.variantId}`}>
        <TableCell className="py-3 pl-4">
          <Link className="font-semibold text-primary hover:underline" to={detailLink(row)} aria-label={`${stock.variantName} at ${stock.locationName}`}>{stock.variantName}</Link>
          <p className="text-xs text-muted-foreground">{[stock.sku, stock.locationName].filter(Boolean).join(" · ")}</p>
        </TableCell>
        <TableCell>
          {risk === "now" ? <StatusBadge tone="danger">Out of stock</StatusBadge>
            : plan?.stockout ? <StatusBadge tone={risk === "next3" ? "danger" : "warning"}>{dateLabel(plan.stockout.date)}</StatusBadge>
              : <span className="text-muted-foreground">{risk === "clear" ? "None in horizon" : "—"}</span>}
        </TableCell>
        <TableCell className="tabular-nums">{healthQuantity(plan ? plan.availability.available : stock.available, stock.unitLabel)}</TableCell>
        <TableCell className="tabular-nums">{healthQuantity(forecast?.selected?.horizonUnits ?? null, stock.unitLabel)}</TableCell>
        <TableCell>{confidence ? <StatusBadge tone={confidence.tone}>{confidence.label}</StatusBadge> : <span className="text-muted-foreground">{failed ? "Unavailable" : "—"}</span>}</TableCell>
        {canPlan && <TableCell className="tabular-nums">
          {healthQuantity(plan?.recommendation.quantity ?? null, stock.unitLabel)}
          {plan && <p className="text-xs text-muted-foreground">{recommendationLabels[plan.recommendation.status]}</p>}
        </TableCell>}
      </TableRow>;
    })}</TableBody>
  </Table>;
}
