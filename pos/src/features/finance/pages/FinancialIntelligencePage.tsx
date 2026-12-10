import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ReportTable } from "@/features/reports/components/ReportTable";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { fetchIntelligence, fetchIntelligenceBacktest, type Intelligence, type IntelligencePeriod } from "../finance.intelligence.api";

const link = "text-sm underline underline-offset-4";
const assessment = { insufficient: "Insufficient data", preliminary: "Preliminary assessment", established: "Established assessment" } as const;
const dimensionState = { stable: "Within threshold", review: "Review", unavailable: "Unavailable" } as const;
const money = (amount: string | null, currency: string) => amount === null ? "—" : `${currency} ${amount}`;
const number = (value: number | null, suffix: string) => value === null ? "—" : `${value.toFixed(2)}${suffix}`;

function Metrics({ fields }: { fields: [string, string][] }) {
  return <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
    {fields.map(([label, value]) => <div key={label}>
      <dt className="text-sm text-muted-foreground">{label}</dt><dd className="font-semibold tabular-nums">{value}</dd>
    </div>)}
  </dl>;
}

function Capital({ data }: { data: Intelligence }) {
  const { workingCapital: capital, cycle, currency } = data;
  return <>
    <Card><CardHeader><CardTitle>Working capital</CardTitle></CardHeader><CardContent className="space-y-3">
      <Metrics fields={[
        ["Operating working capital", money(capital.operating, currency)], ["Recorded inventory", money(capital.inventory, currency)],
        ["Trade receivables", money(capital.receivables, currency)], ["Goods-related payables", money(capital.tradePayables, currency)],
        ["Current assets", money(capital.currentAssets, currency)], ["Current liabilities", money(capital.currentLiabilities, currency)],
        ["Accounting working capital", money(capital.workingCapital, currency)], ["Current ratio", number(capital.currentRatio, "×")],
        ["Quick ratio", number(capital.quickRatio, "×")], ["Cash ratio", number(capital.cashRatio, "×")],
      ]} />
      <p className="text-sm text-muted-foreground">Operating working capital adds inventory and trade receivables, then subtracts goods-related payables. The quick ratio uses verified available cash and trade receivables. Current loan liabilities use outstanding principal due within 365 days.</p>
      {capital.reasons.length > 0 && <details className="space-y-2 text-sm"><summary className="cursor-pointer">Why accounting totals may be unavailable</summary>
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">{capital.reasons.map((item) => <li key={item}>{item}</li>)}</ul>
      </details>}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Cash conversion cycle</CardTitle></CardHeader><CardContent className="space-y-3">
      <Metrics fields={[["Cash conversion cycle", number(cycle.cycleDays, " days")]]} />
      <p className="text-sm text-muted-foreground">{cycle.from} to {cycle.to}. Inventory days plus receivable days, less supplier payable days. Each measure uses average daily posted balances and corresponding turnover.</p>
      <ReportTable data={cycle.dimensions} keyExtractor={(row) => row.key} columns={[
        { key: "name", header: "Measure", render: (row) => row.name },
        { key: "avg", header: "Average balance", render: (row) => money(row.average, currency) },
        { key: "flow", header: "Period turnover", render: (row) => money(row.turnover, currency) },
        { key: "days", header: "Days", render: (row) => number(row.days, "") },
        { key: "basis", header: "Basis and coverage", render: (row) => <div>{row.basis}{row.reason && <p className="text-sm text-muted-foreground">{row.reason}</p>}</div> },
      ]} />
    </CardContent></Card>
  </>;
}

function Runway({ data }: { data: Intelligence }) {
  const { runway, currency } = data;
  return <Card><CardHeader><CardTitle>Operating cash burn and runway</CardTitle></CardHeader><CardContent className="space-y-3">
    <Metrics fields={[
      ["Average monthly net operating burn", money(runway.averageMonthlyBurn, currency)], ["Burn-based runway", number(runway.runwayMonths, " months")],
      ["First forecast shortage", runway.firstShortage ?? "—"], ["First forecast reserve breach", runway.firstReserveBreach ?? "—"],
    ]} />
    <p className="text-sm text-muted-foreground">Forecast through {runway.forecastThrough} · {runway.confidence.level} confidence.</p>
    {runway.reason && <p className="text-sm text-muted-foreground">{runway.reason}</p>}
    <ReportTable data={runway.monthly} keyExtractor={(row) => row.month} columns={[
      { key: "month", header: "Month", render: (row) => row.month }, { key: "in", header: "Operating receipts", render: (row) => money(row.inflow, currency) },
      { key: "out", header: "Operating payments", render: (row) => money(row.outflow, currency) }, { key: "net", header: "Net operating cash", render: (row) => money(row.net, currency) },
      { key: "coverage", header: "Coverage", render: (row) => row.complete ? "Complete" : "Limited" },
    ]} />
    <details className="space-y-2 text-sm"><summary className="cursor-pointer">Runway calculation</summary>
      <p className="text-muted-foreground">Available cash divided by average net operating burn across three complete months. Each month must show a burn, and the highest burn may be at most twice the lowest.</p>
      {runway.confidence.reasons.length > 0 && <ul className="list-disc space-y-1 pl-5 text-muted-foreground">{runway.confidence.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
    </details>
  </CardContent></Card>;
}

function Liquidity({ data }: { data: Intelligence }) {
  const [location, setLocation] = useState("shared");
  const { liquidity, currency } = data;
  const selected = liquidity.rows.find((row) => (row.id === null ? "shared" : String(row.id)) === location) ?? liquidity.rows.at(-1);
  const fmt = (value: string | null) => money(value, currency);
  return <Card><CardHeader><CardTitle>Liquidity by location</CardTitle></CardHeader><CardContent className="space-y-3">
    <p className="text-sm text-muted-foreground">Posted cash movements from {liquidity.from} to {liquidity.to} and scheduled cash through {liquidity.forecastThrough}. A balance is attributed only when its posted lines consistently identify one location. The shared pool is shown once.</p>
    <ReportTable data={liquidity.rows} keyExtractor={(row) => row.id ?? "shared"} columns={[
      { key: "name", header: "Location or pool", render: (row) => <button className={link} type="button"
        onClick={() => setLocation(row.id === null ? "shared" : String(row.id))}>{row.name}</button> },
      { key: "recorded", header: "Recorded cash", render: (row) => fmt(row.recorded) },
      { key: "available", header: "Available cash", render: (row) => fmt(row.available) },
      { key: "receipts", header: "Posted receipts", render: (row) => fmt(row.receipts) },
      { key: "payments", header: "Posted payments", render: (row) => fmt(row.payments) },
      { key: "op", header: "Operating payments", render: (row) => fmt(row.operatingPayments) },
      { key: "transfers", header: "Transfers in / out", render: (row) => `${fmt(row.transfersIn)} / ${fmt(row.transfersOut)}` },
      { key: "planned", header: "Scheduled receipts / payments", render: (row) => `${fmt(row.plannedReceipts)} / ${fmt(row.plannedPayments)}` },
      { key: "peak", header: "Peak scheduled cash need", render: (row) => <div>{fmt(row.peakScheduledCashNeed)}{row.peakDate && <p className="text-sm text-muted-foreground">{row.peakDate}</p>}</div> },
    ]} />
    <p className="text-sm text-muted-foreground">Peak scheduled need is the largest cumulative excess of dated payments over receipts before applying cash balances. Business-wide estimates and forecast flow without a confirmed location remain in the shared pool.</p>
    {selected && <div className="space-y-2"><h3 className="font-medium">{selected.name} accounts</h3>
      <Metrics fields={[["Net posted supplier payments", fmt(selected.supplierPayments)], ["Net posted payroll payments", fmt(selected.payrollPayments)]]} />
      <ReportTable data={selected.accounts} keyExtractor={(row) => row.id} emptyMessage="No attributed accounts in this pool." columns={[
        { key: "name", header: "Account", render: (row) => row.name },
        { key: "recorded", header: "Recorded", render: (row) => money(row.recorded, row.currency ?? currency) },
        { key: "available", header: "Available", render: (row) => money(row.available, row.currency ?? currency) },
        { key: "reason", header: "Attribution basis", render: (row) => row.reason },
      ]} />
    </div>}
  </CardContent></Card>;
}

function HistoricalBacktest({ businessId, period, currency }: { businessId: number | null; period: IntelligencePeriod; currency: string }) {
  const query = useQuery({ queryKey: ["finance", "intelligence", businessId, "backtest", period],
    queryFn: () => fetchIntelligenceBacktest(period), enabled: false });
  const data = query.data;
  return <Card><CardHeader><CardTitle>Saved forecast accuracy</CardTitle></CardHeader><CardContent className="space-y-3">
    <p className="text-sm text-muted-foreground">Compare saved {period}-day forecasts with reconciled actuals over up to six non-overlapping, complete windows.</p>
    <Button variant="outline" onClick={() => void query.refetch()} disabled={query.isFetching}>Run saved forecast backtest</Button>
    {query.isError && <p role="alert" className="text-destructive">{getErrorMessage(query.error)}</p>}
    {data && <>
      <p className="text-sm text-muted-foreground">{data.windows.length} completed windows · Actuals through {data.through}</p>
      <ReportTable data={data.models.flatMap((model) => (["inflow", "outflow", "closing"] as const).map((kind) => ({
        key: `${model.model}:${kind}`, model: model.model, kind, ...model[kind],
      })))} keyExtractor={(row) => row.key} emptyMessage="No complete saved forecast windows with reconciled actuals in this horizon." columns={[
        { key: "model", header: "Model", render: (row) => row.model },
        { key: "kind", header: "Measure", className: "capitalize", render: (row) => row.kind },
        { key: "samples", header: "Daily samples", render: (row) => row.samples ?? "—" },
        { key: "mae", header: "Mean absolute error", render: (row) => money(row.mae ?? null, currency) },
        { key: "bias", header: "Mean bias", render: (row) => money(row.bias ?? null, currency) },
        { key: "wape", header: "Weighted absolute percentage error", render: (row) => number(row.wapePercent ?? null, "%") },
      ]} />
    </>}
  </CardContent></Card>;
}

export function FinancialIntelligencePage() {
  const businessId = useSessionStore((state) => state.businessId);
  const [period, setPeriod] = useState<IntelligencePeriod>("30");
  const query = useQuery({ queryKey: ["finance", "intelligence", businessId, period], queryFn: () => fetchIntelligence(period) });
  const data = query.data;
  return <PageContainer>
    <PageHeader title="Financial Intelligence" description="Working capital, cash runway, and liquidity based on recorded financial evidence."
      actions={<Link className={link} to="/finance/financing">Financing schedules</Link>} />
    <label className="grid max-w-64 gap-1 text-sm">Analysis window<select value={period} className="min-h-9 rounded-md border bg-background px-2"
      onChange={(event) => setPeriod(event.target.value as IntelligencePeriod)}>
      {(["30", "60", "90"] as const).map((days) => <option key={days} value={days}>{days} days</option>)}
    </select></label>
    {query.isPending && <p role="status">Loading financial intelligence…</p>}
    {query.isError && <p role="alert" className="text-destructive">{getErrorMessage(query.error)}</p>}
    {data && <>
      <Card><CardHeader><CardTitle>Financial health</CardTitle></CardHeader><CardContent className="space-y-3">
        <p className="text-sm">{assessment[data.health.assessment]} · {data.health.known} of {data.health.dimensions.length} indicators evaluated · {data.asOf}</p>
        <ReportTable data={data.health.dimensions} keyExtractor={(row) => row.name} columns={[
          { key: "name", header: "Indicator", render: (row) => row.name }, { key: "state", header: "Assessment", render: (row) => dimensionState[row.state] },
          { key: "metric", header: "Evidence", render: (row) => row.metric ?? "—" }, { key: "threshold", header: "Threshold", render: (row) => row.threshold },
          { key: "action", header: "Review", render: (row) => row.state === "stable" ? "—" : <Link className={link} to={row.href}>{row.action}</Link> },
        ]} />
      </CardContent></Card>
      <Capital data={data} /><Runway data={data} /><Liquidity key={businessId} data={data} />
      <HistoricalBacktest businessId={businessId} period={period} currency={data.currency} />
    </>}
  </PageContainer>;
}
