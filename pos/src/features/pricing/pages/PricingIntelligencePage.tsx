import { useDeferredValue, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency } from "@/lib/format";
import { PriceChangeSimulator } from "../components/PriceChangeSimulator";
import { extractApiError } from "../components/RuleDialog";
import {
  getProfitabilityApi, getRecommendationsApi,
  type Classification, type PricingDashboard, type PricingSuggestion, type ScenarioInput,
} from "../pricingIntelligence.api";

const select = "h-9 rounded-md border bg-background px-2 text-sm";
const currency = (value: number | null) => value == null ? "—" : formatCurrency(value);
const percent = (value: number | null) => value == null ? "—" : `${value.toFixed(2)}%`;
const classes = {
  star: { label: "Stars", action: "Protect availability", classes: "border-emerald-500/40 bg-emerald-500/5" },
  traffic_driver: { label: "Traffic drivers", action: "Review price, supplier costs, and discounts", classes: "border-amber-500/40 bg-amber-500/5" },
  hidden_gem: { label: "Hidden gems", action: "Improve visibility or availability", classes: "border-blue-500/40 bg-blue-500/5" },
  underperformer: { label: "Underperformers", action: "Review purchasing or clearance", classes: "border-rose-500/40 bg-rose-500/5" },
} satisfies Record<Classification, { label: string; action: string; classes: string }>;
const matrixOrder: Classification[] = ["hidden_gem", "star", "underperformer", "traffic_driver"];
const channels: Record<string, string> = { pos: "POS", offline: "Offline", custom_storefront: "Storefront", woocommerce: "WooCommerce" };
const reasons: Record<PricingSuggestion["reason"], string> = {
  below_cost: "Catalog price below cost", below_target: "Below target margin",
  supplier_increase: "Accepted supplier cost increased", supplier_decrease: "Accepted supplier cost decreased",
};
const trends = { grossProfit: "Gross profit", margin: "Gross margin", discounts: "Booked discounts" } as const;

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <Card>
      <CardContent className="space-y-1">
        <div className="text-sm text-muted-foreground">{label}</div>
        <div className="text-xl font-semibold tabular-nums">{value}</div>
      </CardContent>
    </Card>
  );
}

function Breakdown({ title, entries }: { title: string; entries: PricingDashboard["channels"] }) {
  const showCost = entries.some((entry) => entry.cogs != null);
  return (
    <Card>
      <CardContent>
        <h3 className="mb-2 font-semibold">{title}</h3>
        <table className="w-full text-sm">
          <thead><tr className="border-b text-muted-foreground">
            <th className="py-2 text-left font-normal">Source</th>
            {showCost && <><th className="py-2 text-right font-normal">Net revenue</th><th className="py-2 text-right font-normal">COGS</th></>}
            <th className="py-2 text-right font-normal">Gross profit</th>
            {entries.some((entry) => entry.contribution != null) && <th className="py-2 text-right font-normal">Recorded contribution</th>}
          </tr></thead>
          <tbody>
            {entries.map((entry) => <tr key={entry.name} className="border-b last:border-0">
              <td className="py-2">{channels[entry.name] ?? entry.name}</td>
              {showCost && <><td className="text-right tabular-nums">{currency(entry.revenue)}</td><td className="text-right tabular-nums">{currency(entry.cogs ?? null)}</td></>}
              <td className="text-right tabular-nums">{currency(entry.grossProfit)}</td>
              {entry.contribution != null && <td className="text-right tabular-nums">{currency(entry.contribution)}</td>}
            </tr>)}
          </tbody>
        </table>
        {!entries.length && <p className="py-2 text-sm text-muted-foreground">No results for this period.</p>}
      </CardContent>
    </Card>
  );
}

export function PricingIntelligencePage() {
  const { hasPermission } = usePermissions();
  const businessId = useSessionStore((state) => state.businessId);
  const locationId = useSessionStore((state) => state.activeLocationId);
  const canViewCost = hasPermission("products.view_cost");
  const canViewProfit = canViewCost && hasPermission("reports.financial.view");
  const [tab, setTab] = useState<"profitability" | "recommendations" | "simulator">(
    canViewProfit ? "profitability" : canViewCost ? "recommendations" : "simulator",
  );
  const [period, setPeriod] = useState("30d");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [channel, setChannel] = useState("");
  const [target, setTarget] = useState("");
  const [volume, setVolume] = useState("20");
  const [trend, setTrend] = useState<keyof typeof trends>("grossProfit");
  const [classification, setClassification] = useState<Classification | "">("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("profit");
  const [page, setPage] = useState(1);
  const [scenario, setScenario] = useState<{ variantId: number; label: string; input: Partial<ScenarioInput> }>();
  const term = useDeferredValue(search.trim());
  const targetMargin = target === "" ? undefined : Number(target);
  const highVolume = Number(volume);
  const validTarget = targetMargin === undefined || (targetMargin >= 0 && targetMargin <= 99.99);
  const validFilters = validTarget && highVolume > 0 && highVolume <= 1_000_000 &&
    (period !== "custom" || Boolean(startDate && endDate && startDate <= endDate));
  const params = {
    period, channel: channel || undefined, classification: classification || undefined, page, limit: 25,
    search: term || undefined, sort, targetMargin, highVolume,
    startDate: period === "custom" ? startDate : undefined, endDate: period === "custom" ? endDate : undefined,
  };
  const dashboard = useQuery({
    queryKey: ["pricing", "intelligence", "profitability", businessId, locationId, params],
    queryFn: () => getProfitabilityApi(params),
    enabled: canViewProfit && tab === "profitability" && validFilters,
  });
  const recommendations = useQuery({
    queryKey: ["pricing", "intelligence", "recommendations", businessId, locationId, targetMargin],
    queryFn: () => getRecommendationsApi(targetMargin),
    enabled: canViewCost && tab === "recommendations" && validTarget,
  });
  const data = dashboard.data;
  const review = recommendations.data;
  function simulate(row: PricingSuggestion) {
    setScenario({
      variantId: row.variantId,
      label: row.name,
      input: {
        currentPrice: row.currentPrice, proposedPrice: row.suggestedPrice ?? row.currentPrice,
        unitCost: Math.round(row.cost * 1_000_000) / 1_000_000, vatPercent: row.inclusiveVat,
        taxTreatment: row.inclusiveVat > 0 ? "inclusive" : "exclusive",
      },
    });
    setTab("simulator");
  }

  return (
    <PageContainer width="wide">
      <PageHeader title="Pricing intelligence" description="Review realized margins, supplier cost changes, and pricing scenarios for this location." />
      <div className="flex flex-wrap gap-2" aria-label="Pricing intelligence views">
        {canViewProfit && <Button variant={tab === "profitability" ? "default" : "outline"} onClick={() => setTab("profitability")}>Profitability</Button>}
        {canViewCost && <Button variant={tab === "recommendations" ? "default" : "outline"} onClick={() => setTab("recommendations")}>Recommendations</Button>}
        <Button variant={tab === "simulator" ? "default" : "outline"} onClick={() => { setScenario(undefined); setTab("simulator"); }}>Price simulator</Button>
      </div>
      {tab === "simulator" && <PriceChangeSimulator key={scenario?.variantId ?? "manual"} initial={scenario?.input} product={scenario?.label} />}
      {tab === "profitability" && (
        <div className="space-y-4">
          <Card><CardContent className="flex flex-wrap items-end gap-3">
            <label className="grid gap-1 text-sm">Period
              <select className={select} value={period} onChange={(e) => { setPeriod(e.target.value); setPage(1); }}>
                <option value="7d">Last 7 days</option><option value="30d">Last 30 days</option>
                <option value="90d">Last 90 days</option><option value="custom">Custom range</option>
              </select>
            </label>
            {period === "custom" && <>
              <label className="grid gap-1 text-sm">From<Input type="date" value={startDate} onChange={(e) => { setStartDate(e.target.value); setPage(1); }} /></label>
              <label className="grid gap-1 text-sm">Through<Input type="date" value={endDate} onChange={(e) => { setEndDate(e.target.value); setPage(1); }} /></label>
            </>}
            <label className="grid gap-1 text-sm">Sales channel
              <select className={select} value={channel} onChange={(e) => { setChannel(e.target.value); setPage(1); }}>
                <option value="">All channels</option>{Object.entries(channels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm">Target gross margin (%)
              <Input className="w-32" type="number" min={0} max={99.99} step="0.01" placeholder={String(data?.thresholds.targetMargin ?? "Default")} value={target}
                onChange={(e) => { setTarget(e.target.value); setPage(1); }} />
            </label>
            <label className="grid gap-1 text-sm">High volume (net units)
              <Input className="w-36" type="number" min={0.01} max={1_000_000} step="0.01" value={volume}
                onChange={(e) => { setVolume(e.target.value); setPage(1); }} />
            </label>
          </CardContent></Card>
          {!validFilters && <p role="status" className="text-sm text-muted-foreground">Enter a valid period and matrix thresholds.</p>}
          {dashboard.isFetching && <p role="status" className="text-sm text-muted-foreground">Loading profitability…</p>}
          {dashboard.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(dashboard.error, "Could not load profitability.")}</p>}
          {validFilters && data && (
            <>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <Stat label="Net merchandise revenue" value={currency(data.totals.revenue)} />
                <Stat label="Gross profit" value={currency(data.totals.grossProfit)} />
                <Stat label="Gross margin" value={percent(data.totals.margin)} />
                <Stat label="Recorded contribution" value={currency(data.totals.contribution)} />
              </div>
              <div className="text-sm text-muted-foreground">
                {data.totals.belowTarget} variants below target · {data.totals.lossVariants} with gross losses · {currency(data.totals.discounts)} in booked discounts.
                {data.totals.pendingProposals == null ? "" : ` ${data.totals.pendingProposals} pending price proposals across the business.`}
                {data.totals.scheduledChanges == null ? "" : ` ${data.totals.scheduledChanges} approved schedules apply to this location.`}
                Gross profit uses cost at sale. Order-level adjustments and refunds are allocated to merchandise. Contribution includes recorded shipping, packing, gateway and marketplace costs.
              </div>
              <div className="grid gap-4 xl:grid-cols-[1.2fr_1fr]">
                <Card><CardContent className="space-y-3">
                  <div className="flex justify-between gap-3"><h2 className="font-semibold">Daily trend</h2>
                    <select className={select} aria-label="Trend metric" value={trend} onChange={(e) => setTrend(e.target.value as keyof typeof trends)}>
                      {Object.entries(trends).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </div>
                  {data.series.length > 0 ? <div className="h-56 min-w-0" aria-label={trends[trend]}>
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={data.series} margin={{ left: 15, right: 12, top: 8, bottom: 0 }}>
                        <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                        <XAxis dataKey="day" tickFormatter={(day: string) => day.slice(5)} tick={{ fontSize: 12 }} />
                        <YAxis width={62} tick={{ fontSize: 12 }} tickFormatter={(value: number) => trend === "margin" ? `${value}%` : value.toLocaleString()} />
                        <Tooltip formatter={(value) => [trend === "margin" ? percent(Number(value)) : currency(Number(value)), trends[trend]]} />
                        <Line type="linear" dataKey={trend} stroke="var(--chart-1)" strokeWidth={2} dot={data.series.length === 1} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div> : <p className="py-12 text-center text-sm text-muted-foreground">No sales or refunds for this period.</p>}
                </CardContent></Card>
                <Card><CardContent className="space-y-3">
                  <h2 className="font-semibold">Profitability matrix</h2>
                  <p className="text-sm text-muted-foreground">High volume starts at {data.thresholds.highVolume} net units. High margin starts at {data.thresholds.targetMargin}%.</p>
                  <div className="grid grid-cols-2 gap-2">
                    {matrixOrder.map((key) => {
                      const cell = data.matrix.find((item) => item.classification === key);
                      return <button key={key} type="button" aria-pressed={classification === key}
                        className={`min-h-24 space-y-1 rounded-md border p-3 text-left text-sm ${classes[key].classes} ${classification === key ? "ring-2 ring-primary" : ""}`}
                        onClick={() => { setClassification(classification === key ? "" : key); setPage(1); }}>
                        <div className="font-semibold">{classes[key].label} · {cell?.count ?? 0}</div>
                        <div className="tabular-nums">{currency(cell?.grossProfit ?? 0)}</div>
                        <div className="text-xs text-muted-foreground">{classes[key].action}</div>
                      </button>;
                    })}
                  </div>
                </CardContent></Card>
              </div>
              <div className="grid gap-4 lg:grid-cols-3">
                <Breakdown title="Profit by channel" entries={data.channels} /><Breakdown title="Profit by category" entries={data.categories} />
                <Breakdown title="Profit by brand" entries={data.brands} />
              </div>
              <Card><CardContent className="space-y-3">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <h2 className="font-semibold">Variant profitability</h2>
                  <div className="flex flex-wrap items-center gap-2">
                    {classification && <Button size="sm" variant="outline" onClick={() => { setClassification(""); setPage(1); }}>{classes[classification].label} · Clear</Button>}
                    <Input aria-label="Search products or SKU" placeholder="Search products or SKU" className="w-52" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
                    <select aria-label="Sort variants" className={select} value={sort} onChange={(e) => { setSort(e.target.value); setPage(1); }}>
                      <option value="profit">Highest gross profit</option><option value="margin">Lowest margin</option>
                      <option value="quantity">Highest volume</option><option value="discount">Highest discounts</option>
                    </select>
                  </div>
                </div>
                <div className="overflow-x-auto"><table className="w-full text-sm">
                  <thead className="border-b text-muted-foreground"><tr>
                    <th className="p-2 text-left">Product</th><th className="p-2 text-right">Net units</th>
                    <th className="p-2 text-right">Net revenue</th><th className="p-2 text-right">Gross profit</th>
                    <th className="p-2 text-right">Margin</th><th className="p-2 text-right">Discounts</th><th className="p-2 text-left">Matrix</th>
                  </tr></thead>
                  <tbody>{data.rows.map((row) => <tr key={row.variantId} className="border-b">
                    <td className="p-2"><div className="font-medium">{row.name}</div><div className="text-xs text-muted-foreground">{row.sku}</div></td>
                    <td className="p-2 text-right tabular-nums">{row.quantity.toLocaleString()}</td>
                    <td className="p-2 text-right tabular-nums">{currency(row.revenue)}</td>
                    <td className="p-2 text-right tabular-nums">{currency(row.grossProfit)}</td>
                    <td className="p-2 text-right tabular-nums">{percent(row.margin)}</td>
                    <td className="p-2 text-right tabular-nums">{currency(row.discounts)}</td>
                    <td className="p-2"><Badge variant="outline">{classes[row.classification].label}</Badge></td>
                  </tr>)}</tbody>
                </table></div>
                {!data.rows.length && <p className="text-sm text-muted-foreground">No variants match these filters.</p>}
                <div className="flex justify-between text-sm">
                  <span>{data.totalRows} variants</span>
                  <div className="flex gap-2"><Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
                    <Button size="sm" variant="outline" disabled={page * 25 >= data.totalRows} onClick={() => setPage(page + 1)}>Next</Button></div>
                </div>
              </CardContent></Card>
            </>
          )}
        </div>
      )}
      {tab === "recommendations" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <label className="grid gap-1 text-sm">Target gross margin (%)
              <Input className="w-40" type="number" min={0} max={99.99} step="0.01" placeholder={String(review?.targetMargin ?? "Default")} value={target}
                onChange={(e) => setTarget(e.target.value)} />
            </label>
            {hasPermission("pricing.history.view") && <Button variant="outline" nativeButton={false} render={<Link to="/pricing/proposals" />}>Price proposals</Button>}
          </div>
          {!validTarget && <p role="status" className="text-sm text-muted-foreground">Enter a target margin below 100%.</p>}
          {recommendations.isFetching && <p role="status" className="text-sm text-muted-foreground">Checking current price and cost evidence…</p>}
          {recommendations.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(recommendations.error, "Could not load recommendations.")}</p>}
          {validTarget && review && <>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Variants to review" value={review.total} /><Stat label="Below cost" value={review.belowCost} />
              <Stat label="Supplier cost increases" value={review.supplierIncreases} /><Stat label="Cost unavailable" value={review.missingCost} />
            </div>
            <p className="text-sm text-muted-foreground">Target {review.targetMargin}%. Suggestions use current catalog prices and the selected location’s costs. They estimate per-unit impact at the same volume.</p>
            {review.rows.length < review.total && <p className="text-sm text-muted-foreground">Showing the {review.rows.length} highest-priority reviews.</p>}
            {review.rows.length === 0 && <p className="text-sm text-muted-foreground">No pricing opportunities detected from the available costs.</p>}
            {review.rows.map((row) => (
              <Card key={row.variantId}><CardContent className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div><h3 className="font-semibold">{row.name}</h3><p className="text-xs text-muted-foreground">{row.sku}</p></div>
                  <div className="flex flex-wrap gap-2"><Badge variant="outline">{reasons[row.reason]}</Badge><Badge variant="secondary">Needs review</Badge></div>
                </div>
                <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                  <div><div className="text-muted-foreground">Current price / margin</div>{currency(row.currentPrice)} · {percent(row.margin)}</div>
                  <div><div className="text-muted-foreground">{row.costBasis === "supplier_landed" ? "Replacement landed cost" : "Sellable stock cost"}</div>{currency(row.cost)}</div>
                  <div><div className="text-muted-foreground">Suggested price / margin</div>{currency(row.suggestedPrice)} · {percent(row.expectedMargin)}
                    {row.priceChangePercent != null && row.priceChangePercent !== 0 && <div className="text-xs text-muted-foreground">{percent(row.priceChangePercent)} catalog price increase</div>}
                  </div>
                  <div><div className="text-muted-foreground">Estimated profit change per unit</div>{currency(row.impactPerUnit)}</div>
                </div>
                <p className="text-sm text-muted-foreground">On-hand margin {percent(row.onHandMargin)} · Replacement margin {percent(row.replacementMargin)}</p>
                {row.forecastAssumptions && <div className="text-sm text-muted-foreground">
                  <p>Forecast assumptions · {row.forecastAssumptions.horizonDays} days · {row.forecastAssumptions.units == null ? "Demand unavailable" : `${row.forecastAssumptions.units.toFixed(1)} units`}
                    {" · "}{row.forecastAssumptions.confidence.replaceAll("_", " ")} confidence
                    {row.forecastAssumptions.scheduledIncomingUnits == null ? "" : ` · ${row.forecastAssumptions.scheduledIncomingUnits} scheduled incoming`}
                    {row.forecastAssumptions.stockout ? ` · Stockout ${row.forecastAssumptions.stockout.date}` : ""}
                  </p>
                  {row.forecastAssumptions.inventoryReview && <p>{row.forecastAssumptions.inventoryReview}</p>}
                </div>}
                {row.supplierChange && hasPermission("purchases.view") && <Link className="text-sm underline"
                  to={`/procurement/suppliers/${row.supplierChange.supplierId}`}>Review supplier</Link>}
                <p className="text-sm text-muted-foreground">{row.supplierChange
                  ? `${row.supplierChange.supplierName} · Purchase ${currency(row.supplierChange.previousPurchaseCost)} → ${currency(row.supplierChange.purchaseCost)} (${percent(row.purchaseCostChangePercent)}) · Landed ${currency(row.supplierChange.previousLandedCost)} → ${currency(row.supplierChange.landedCost)} (${percent(row.costChangePercent)}) · Prior margin ${percent(row.previousMargin)}`
                  : "Evidence uses current sellable lots. A comparable supplier receipt is unavailable."}
                </p>
                <Button variant="outline" size="sm" onClick={() => simulate(row)}>Simulate price</Button>
              </CardContent></Card>
            ))}
          </>}
        </div>
      )}
    </PageContainer>
  );
}
