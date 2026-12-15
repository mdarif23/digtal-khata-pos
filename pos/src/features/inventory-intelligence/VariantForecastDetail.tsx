import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { Link } from "react-router";
import type { ReactNode } from "react";
import { EmptyState } from "@/components/common/EmptyState";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getVariantHealth } from "@/features/inventory-health/inventoryHealth.api";
import { healthMoney, healthQuantity, healthTimestamp } from "@/features/inventory-health/inventoryHealth.presentation";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { DemandChart, ProjectionChart } from "./ForecastCharts";
import { AdvancedDemandPlanning } from "./AdvancedDemandPlanning";
import { getDemandForecast, getReplenishment, type DemandSeries, type ForecastOptions, type Replenishment } from "./inventoryIntelligence.api";
import { purchasePlannerPath } from "./purchasePlanning.api";
import {
  confidenceLabels, dateLabel, intelligencePath, methodLabels, recommendationLabels, reviewReasons, withSearch,
} from "./inventoryIntelligence.presentation";

interface Props {
  variantId: number;
  branch: number;
  branchName: string;
  params: URLSearchParams;
  options: ForecastOptions;
  scopeKey: string;
  canPlan: boolean;
  controls: ReactNode;
}

const confidenceReasons: Record<string, string> = {
  business_assumptions: "Planning adjustments have been applied. The accuracy results below describe statistical methods.",
  incomplete_observation_window: "Some days in the history are missing or affected by stock availability.",
  few_nonzero_observations: "Few reliable days recorded any sales.",
  limited_recent_observations: "Recent sales observations are limited.",
  high_demand_variability: "Daily sales have varied substantially.",
  limited_rolling_evaluation: "Few complete periods were available to check forecast accuracy.",
  relative_error_unavailable: "A relative accuracy score is unavailable for these sales volumes.",
  high_evaluation_error: "Historical forecast error was high.",
  high_evaluation_bias: "The forecast consistently over- or underestimated demand in testing.",
  historical_data_reconstructed: "Accuracy is based on reconstructed sales and availability records.",
};

function Evidence({ data, unit }: { data: DemandSeries; unit: string | null }) {
  const { forecast } = data;
  const confidence = confidenceLabels[forecast.confidence.level];
  const scoredPeriods = forecast.backtest.evaluation.scoredFolds;
  const comparisons = forecast.comparisonForecasts;
  return <Card className="gap-3 p-4 shadow-none">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">Forecast evidence</h2>
      <StatusBadge tone={confidence.tone}>{confidence.label}</StatusBadge>
    </div>
    {forecast.selected && <p className="text-sm">{methodLabels[forecast.selected.model.method]} · {healthQuantity(forecast.selected.dailyUnits, unit)} per day</p>}
    <p className="text-sm text-muted-foreground">{forecast.eligibleDays} reliable days · {forecast.stockoutDays} affected by stockouts · {forecast.unknownDays} unknown</p>
    {!forecast.selected && forecast.eligibleDays < forecast.minimumEligibleDays &&
      <p className="text-sm text-muted-foreground">{forecast.minimumEligibleDays} reliable days are needed for this history window.</p>}
    {forecast.observationStart && forecast.observationEnd && <p className="text-xs text-muted-foreground">
      History window {dateLabel(forecast.observationStart)} – {dateLabel(forecast.observationEnd)} · Forecast refreshed {healthTimestamp(data.forecastRefreshedAt ?? data.asOf, data.timezone)}
    </p>}
    {forecast.confidence.reasons.some((reason) => confidenceReasons[reason]) && <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
      {forecast.confidence.reasons.map((reason) => confidenceReasons[reason]
        ? <li key={reason}>{confidenceReasons[reason]}</li> : null)}
    </ul>}
    {(comparisons?.length || scoredPeriods > 0) ? <details className="rounded-md border">
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium">Compare forecast models</summary>
      <p className="px-3 pb-2 text-xs text-muted-foreground">{scoredPeriods > 0
        ? `Accuracy from ${scoredPeriods} historical test ${scoredPeriods === 1 ? "period" : "periods"}`
        : "Historical accuracy needs a complete test period."}</p>
      <Table scrollLabel="Forecast model comparison">
        <TableHeader><TableRow><TableHead>Method</TableHead>{comparisons && <TableHead>{forecast.horizon}-day estimate</TableHead>}
          <TableHead>Mean absolute error</TableHead><TableHead>Relative error</TableHead></TableRow></TableHeader>
        <TableBody>{forecast.backtest.methods.map(({ model, evaluation }) => <TableRow key={model.method}>
          <TableCell>{methodLabels[model.method]}
            {comparisons && model.method === "moving_average" && <span className="block text-xs text-muted-foreground">Statistical default</span>}
          </TableCell>
          {comparisons && <TableCell>{healthQuantity(comparisons.find(({ model: estimate }) => estimate.method === model.method)?.horizonUnits ?? null, unit)}</TableCell>}
          <TableCell>{healthQuantity(evaluation?.mae ?? null, unit)}</TableCell>
          <TableCell>{evaluation?.wape != null ? new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(evaluation.wape) : "—"}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </details> : null}
  </Card>;
}

function ReplenishmentEvidence({ plan, unit }: { plan: Replenishment; unit: string | null }) {
  const { recommendation, leadTime, safetyStock } = plan;
  const unitValues: [string, number | null][] = [
    ["Safety stock", safetyStock.units], ["Reorder point", recommendation.reorderPoint],
    ["Target stock", recommendation.target], ["Inventory position", recommendation.position],
    ["Expected unmet demand", plan.projectedUnmetUnits],
  ];
  return <Card className="gap-3 p-4 shadow-none">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">Replenishment</h2>
      <StatusBadge tone={recommendation.status === "order_now" ? "warning" : "neutral"}>{recommendationLabels[recommendation.status]}</StatusBadge>
    </div>
    {recommendation.reason && reviewReasons[recommendation.reason] && <p className="text-sm text-muted-foreground">{reviewReasons[recommendation.reason]}</p>}
    {recommendation.stockoutBeforeNewReceipt && <p className="text-sm text-destructive">A stockout is expected before a new order could arrive.</p>}
    {recommendation.orderBy && <p className="text-sm font-medium">Order by {dateLabel(recommendation.orderBy)}</p>}
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
      <div><dt className="text-xs text-muted-foreground">Supplier lead time</dt><dd>
        {leadTime.days == null ? "Unknown" : `${leadTime.days} days · ${leadTime.source === "historical" ? `${leadTime.full.samples} receipts` : "configured"}`}
      </dd></div>
      {unitValues.map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="tabular-nums">{healthQuantity(value, unit)}</dd></div>)}
    </dl>
    {safetyStock.method === "unconfigured" && <p className="text-xs text-muted-foreground">A zero-unit safety buffer is used for this projection.</p>}
  </Card>;
}

const inboundTiming = { scheduled: "Scheduled", undated: "No date", unconfirmed: "Unconfirmed", overdue: "Overdue", outside_horizon: "After horizon" };

function InboundTable({ plan, unit }: { plan: Replenishment; unit: string | null }) {
  return <Card className="gap-3 py-0 shadow-none">
    <div className="space-y-1 px-4 pt-4">
      <h2 className="text-base font-semibold">Incoming supply</h2>
      <p className="text-xs text-muted-foreground">Only scheduled lines contribute to the projection.{plan.hasUnknownShelfLife && " Some units have unknown shelf life."}</p>
    </div>
    {plan.inbound.length ? <Table scrollLabel="Scrollable incoming supply table">
      <TableHeader><TableRow><TableHead className="pl-4">Source</TableHead><TableHead>Open quantity</TableHead><TableHead>Expected date</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
      <TableBody>{plan.inbound.map((line) => <TableRow key={`${line.kind}:${line.lineId}`}>
        <TableCell className="pl-4">{line.kind === "purchase" ? "Purchase order" : "Transfer"} #{line.sourceId}</TableCell>
        <TableCell>{healthQuantity(line.quantity, unit)}
          {!!line.restricted && <p className="text-xs text-warning">{healthQuantity(line.restricted, unit)} excluded from supply</p>}
        </TableCell><TableCell>{line.expectedDate ? dateLabel(line.expectedDate) : "—"}</TableCell>
        <TableCell><StatusBadge tone={line.timing === "scheduled" ? "info" : line.timing === "overdue" ? "warning" : "neutral"}>{inboundTiming[line.timing]}</StatusBadge></TableCell>
      </TableRow>)}</TableBody>
    </Table> : <p className="px-4 pb-4 text-sm text-muted-foreground">No open purchases or inbound transfers for this variant at this location.</p>}
  </Card>;
}

export default function VariantForecastDetail({ variantId, branch, branchName, params, options, scopeKey, canPlan, controls }: Props) {
  const metadata = useQuery({
    queryKey: ["inventory-intelligence", scopeKey, "variant", variantId, branch],
    queryFn: ({ signal }) => getVariantHealth(variantId, branch, signal), retry: false,
  });
  const demand = useQuery({
    queryKey: ["inventory-intelligence", scopeKey, "detail", variantId, branch, options],
    queryFn: ({ signal }) => getDemandForecast(variantId, branch, options, signal), retry: false,
  });
  const replenishment = useQuery({
    queryKey: ["inventory-intelligence", scopeKey, "projection", variantId, branch, options],
    queryFn: ({ signal }) => getReplenishment(variantId, branch, options, signal), enabled: canPlan, retry: false,
  });
  const plan = replenishment.data;
  const back = new URLSearchParams(params);
  back.delete("branch");
  const health = metadata.data?.locations.find(({ locationId }) => locationId === branch);
  const unit = metadata.data?.unitLabel ?? null;
  const available = plan ? plan.availability.available : health?.available ?? null;
  const refreshing = metadata.isFetching || demand.isFetching || replenishment.isFetching;

  return <>
    <Link to={withSearch(intelligencePath, back)} className={buttonVariants({ variant: "ghost", size: "sm" })}><ArrowLeft aria-hidden="true" /> Back to forecasts</Link>
    <PageHeader title={metadata.data?.variantName ?? `Variant #${variantId}`}
      description={[metadata.data?.sku, branchName, metadata.data?.categoryName].filter(Boolean).join(" · ")}
      actions={<>
        <Link className={buttonVariants({ variant: "outline" })}
          to={`/inventory-health/variants/${variantId}?locationId=${branch}`}>Inventory Health</Link>
        {canPlan && <Link className={buttonVariants({ variant: "outline" })} to={withSearch(purchasePlannerPath,
          new URLSearchParams({ variant: String(variantId), branch: String(branch), window: String(options.window), horizon: String(options.horizon) }))}>
          Plan purchase
        </Link>}
        <Button variant="outline" disabled={refreshing} onClick={() => {
        void metadata.refetch();
        void demand.refetch();
        if (canPlan) void replenishment.refetch();
        }}><RefreshCw aria-hidden="true" /> Refresh</Button>
      </>} />
    {controls}
    {demand.isPending ? <Skeleton role="status" aria-label="Loading variant forecast" className="h-52 w-full" /> :
      demand.isError ? <EmptyState title="Could not load the demand forecast" description={getErrorMessage(demand.error)}
        action={<Button variant="outline" onClick={() => void demand.refetch()}>Retry</Button>} /> : <>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[
            { label: "Available stock", value: healthQuantity(available, unit) },
            { label: `${options.horizon}-day forecast`, value: healthQuantity(demand.data.forecast.selected?.horizonUnits ?? null, unit) },
            ...(canPlan ? [
              { label: "Stockout date", value: plan?.stockout ? (plan.stockout.timing === "current" ? "Out of stock" : dateLabel(plan.stockout.date)) : plan?.projectedInventory.length ? "None in horizon" : "—" },
              { label: "Recommended quantity", value: healthQuantity(plan?.recommendation.quantity ?? null, unit) },
            ] : []),
          ].map(({ label, value }) => <Card className="gap-1 px-4 py-3 shadow-none" key={label}>
            <p className="text-xs text-muted-foreground">{label}</p><p className="text-lg font-semibold tabular-nums">{value}</p>
          </Card>)}
        </div>
        {(health || plan) && <p className="text-sm text-muted-foreground">
          {healthQuantity(plan?.availability.onHand ?? health?.onHand ?? null, unit)} on hand · {healthQuantity(plan?.availability.reserved ?? (health ? health.onlineReserved + health.cardReserved : null), unit)} reserved
          {health?.valuation && metadata.data && ` · ${healthMoney(health.valuation.knownInventoryCost, metadata.data.currency)} known inventory value`}
        </p>}
        {plan && (plan.availability.expired > 0 || !!plan.availability.restricted) &&
          <p className="text-sm text-warning">Excluded from planning · {healthQuantity(plan.availability.expired, unit)} expired
            {" · "}{healthQuantity(plan.availability.restricted ?? 0, unit)} blocked by quality or shelf-life rules</p>}
        {!canPlan && <p className="text-sm text-muted-foreground">Stockout projections and order quantities require purchase viewing access.</p>}
        {canPlan && replenishment.isPending && <p role="status" className="text-sm text-muted-foreground">Loading the inventory projection…</p>}
        {canPlan && replenishment.isError && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          Could not load the inventory projection. <Button variant="outline" size="sm" onClick={() => void replenishment.refetch()}>Retry projection</Button>
        </div>}
        <div className={plan ? "grid gap-4 xl:grid-cols-2" : "grid gap-4"}>
          <DemandChart data={demand.data} unit={unit} />
          {plan && <ProjectionChart plan={plan} unit={unit} />}
          <Evidence data={demand.data} unit={unit} />
          {plan && <ReplenishmentEvidence plan={plan} unit={unit} />}
        </div>
        {plan && <InboundTable plan={plan} unit={unit} />}
        <AdvancedDemandPlanning key={`${scopeKey}:${variantId}:${branch}:${options.window}:${options.horizon}`}
          scope={{ variantId, branch, ...options }} scopeKey={scopeKey} unit={unit} timezone={demand.data.timezone}
          initialOpen={params.get("planning") === "1"} source={Number(params.get("source"))} />
      </>}
  </>;
}
