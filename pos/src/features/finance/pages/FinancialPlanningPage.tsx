import { useState, type FormEvent } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ReportTable } from "@/features/reports/components/ReportTable";
import { ReportTrendChart } from "@/features/reports/components/ReportChart";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { cashRiskHorizons } from "../finance.cashRisk.api";
import { PlanningStockPanel } from "../components/PlanningStockPanel";
import { previewPlanning, type ClearancePlan, type Impact, type LabeledPayment, type Payment, type PlanningKind,
  type PlanningPreview, type PlanningRequest, type PlanOption } from "../finance.planning.api";

const modes = { purchase: "Purchasing", reinvestment: "Reinvestment", withdrawal: "Withdrawals", recovery: "Stock recovery" } as const;
type Mode = keyof typeof modes;
const conditions = { within_model: "Within modeled limits", breach: "Shortage or reserve breach", outside_horizon: "Payments beyond the forecast", unavailable: "Capacity unavailable" } as const;
const linkStyle = "text-sm underline underline-offset-4";
const selectStyle = "min-h-9 rounded-md border bg-background px-2 text-sm";
const currencyAmount = (value: string | number | null, currency: string) => value === null ? "—" : `${currency} ${typeof value === "number" ? value.toFixed(2) : value}`;
const newPayment = (date: string): Payment => ({ date, amount: "" });

function PaymentEditor<T extends Payment & { label?: string }>({ date, currency, rows, onChange, addLabel, makePayment, min = 0, max = 12, dateLabel = "Payment date" }: {
  date: string; currency: string; addLabel: string; rows: T[]; onChange: (rows: T[]) => void; makePayment: () => T; min?: number; max?: number; dateLabel?: string;
}) {
  function update(index: number, next: Partial<LabeledPayment>) {
    onChange(rows.map((row, i) => i === index ? { ...row, ...next } : row));
  }
  return <div className="space-y-2">
    {rows.map((row, index) => <div key={index} className="flex flex-wrap items-end gap-2">
      {row.label !== undefined && <label className="grid gap-1 text-sm">Description<Input value={row.label} required maxLength={100}
        onChange={(event) => update(index, { label: event.target.value })} /></label>}
      <label className="grid gap-1 text-sm">{dateLabel}<Input type="date" min={date} value={row.date} required
        onChange={(event) => update(index, { date: event.target.value })} /></label>
      <label className="grid gap-1 text-sm">Amount ({currency})<Input inputMode="decimal" pattern="[0-9]{1,12}(\.[0-9]{1,2})?" value={row.amount} required
        onChange={(event) => update(index, { amount: event.target.value })} /></label>
      <Button variant="ghost" size="sm" disabled={rows.length <= min}
        onClick={() => onChange(rows.filter((_, i) => i !== index))}>Remove payment</Button>
    </div>)}
    <Button variant="outline" size="sm" disabled={rows.length >= max}
      onClick={() => onChange([...rows, makePayment()])}>{addLabel}</Button>
  </div>;
}

function Budget({ data, mode }: { data: PlanningPreview; mode: Mode }) {
  const [date, setDate] = useState(data.origin);
  const selected = data.baseline.daily.find((day) => day.date === date);
  const displayDate = date < data.origin || date > data.to ? data.origin : date;
  const limit = displayDate === data.origin ? data.immediateCapacity : selected?.capacityFromDate ?? null;
  const metrics = [
    [mode === "withdrawal" ? "Estimated withdrawal limit from selected date" : mode === "reinvestment" ? "Reinvestment capacity from selected date" : "Purchasing capacity from selected date", limit],
    ["Available cash today", data.available], ["Emergency reserve target", data.reserveTarget],
    ...(mode === "reinvestment" || mode === "withdrawal" ? [
      ["Net profit this month to date", data.growth.netProfit], ["Recorded retained earnings balance", data.growth.retainedEarnings],
      ["Recorded capital contributed", data.growth.owner.contributed], ["Recorded capital withdrawals", data.growth.owner.returned],
      ["Recorded owner distributions", data.growth.owner.distributed],
    ] : []),
  ];
  return <Card><CardHeader><CardTitle>Discretionary cash budget</CardTitle></CardHeader><CardContent className="space-y-3">
    <label className="grid max-w-52 gap-1 text-sm">Budget payment date<Input type="date" min={data.origin} max={data.to} value={displayDate}
      onChange={(event) => setDate(event.target.value || data.origin)} /></label>
    <dl className="grid gap-3 sm:grid-cols-3">
      {metrics.map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt>
        <dd className="text-lg font-semibold tabular-nums">{currencyAmount(value ?? null, data.currency)}</dd></div>)}
    </dl>
    <p className="text-sm text-muted-foreground">The limit uses the lowest daily headroom from the payment date through {data.to}. Payments are evaluated before receipts on the same day.
      {data.reserveTarget === null && data.confidence.level !== "unavailable" && " The calculation uses a zero cash floor when no reserve target is set."}</p>
    {mode === "withdrawal" && <p className="text-sm text-muted-foreground">The limit estimates cash capacity under the forecast assumptions. Ownership rules and distribution approvals are handled separately.</p>}
    {mode === "reinvestment" && <p className="text-sm text-muted-foreground">Net profit and retained earnings are accounting balances. The cash budget reflects the timing of obligations and the reserve.</p>}
    {data.confidence.reasons.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
      {data.confidence.reasons.map((reason) => <li key={reason}>{reason}</li>)}
    </ul>}
    {data.commitmentCount > 0 && <details className="space-y-2 text-sm"><summary className="cursor-pointer">Cash held for {data.commitmentCount} additional obligations or commitments</summary>
      <ul className="max-h-40 space-y-1 overflow-y-auto">{data.commitments.map((row) => <li key={row.id}>{row.date} · {row.label} · {currencyAmount(row.amount, data.currency)} · {row.basis}</li>)}</ul>
    </details>}
  </CardContent></Card>;
}

function PlanningResults({ data }: { data: PlanningPreview }) {
  const [which, setWhich] = useState("base");
  const [page, setPage] = useState(1);
  const fmt = (amount: string | number | null) => currencyAmount(amount, data.currency);
  const result = data.recovery;
  const cases: { key: string; name: string; impact: Impact }[] = [{ key: "base", name: "Baseline", impact: data.baseline }];
  data.options.forEach((row, index) => {
    cases.push({ key: `plan${index}`, name: row.name, impact: row });
    if (row.withPotentialBenefits) cases.push({ key: `benefit${index}`, name: `${row.name} with potential receipts`, impact: row.withPotentialBenefits });
  });
  if (result) cases.push({ key: "recovery", name: "With estimated clearance", impact: result.impact });
  const active = cases.find((item) => item.key === which) ?? cases[0]!;
  const validPage = Math.min(page, Math.max(1, Math.ceil(active.impact.daily.length / 14)));
  const series = cases.filter(({ key }) => key === "base" || key === active.key);
  const plot = data.baseline.daily.map((row, index) => ({ date: row.date,
    ...Object.fromEntries(series.map((item) => [item.key, Number(item.impact.daily[index]?.availableClose ?? row.availableClose)])),
    ...(data.reserveTarget === null ? {} : { reserve: Number(data.reserveTarget) }),
  }));
  const lines = series.map((item, index) => ({ key: item.key, name: item.name, color: index === 0 ? "#2563eb" : "#059669" }));
  if (data.reserveTarget !== null) lines.push({ key: "reserve", name: "Reserve target", color: "#b45309" });

  return <>
    {data.options.length > 0 && <Card><CardHeader><CardTitle>Payment plan comparison</CardTitle></CardHeader><CardContent className="space-y-3">
      <ReportTable data={data.options} keyExtractor={(_, index) => index} columns={[
        { key: "name", header: "Payment option", render: (row) => <div>{row.name}<p className="text-sm text-muted-foreground">{conditions[row.status]}</p></div> },
        { key: "now", header: "Due today", render: (row) => fmt(row.immediatePayment) },
        { key: "later", header: "Due later", render: (row) => fmt(row.futurePayment) },
        { key: "total", header: "Total commitment", render: (row) => fmt(row.totalPayment) },
        { key: "difference", header: "Cost difference vs first option", render: (row) => fmt(row.costDifference) },
        { key: "close", header: "Closing available cash", render: (row) => fmt(row.closingAvailable) },
        { key: "gap", header: "Maximum funding gap", render: (row) => fmt(row.fundingGap) },
        { key: "shortage", header: "First shortage", render: (row) => row.firstShortage ?? "—" },
        { key: "reserve", header: "First reserve breach", render: (row) => row.firstReserveBreach ?? "—" },
        { key: "outside", header: "Payments beyond window", render: (row) => fmt(row.paymentsOutside) },
      ]} />
      {data.options.some((row) => row.withPotentialBenefits) && <p className="text-sm text-muted-foreground">User-entered benefits appear on a separate cash path. The payment assessment excludes those receipts.</p>}
      {data.options.map((row, index) => row.obligationsOnRiskDates.length > 0 && <details key={index} className="text-sm">
        <summary className="cursor-pointer">{row.name} · obligations on shortage or reserve-breach dates</summary>
        <ul className="mt-1 space-y-1">{row.obligationsOnRiskDates.map((item) => <li key={item.id}>{item.date} · {item.label} · {fmt(item.amount)}</li>)}</ul>
      </details>)}
    </CardContent></Card>}
    {result && <Card><CardHeader><CardTitle>Estimated clearance recovery</CardTitle></CardHeader><CardContent className="space-y-2">
      <p className="text-sm">{result.quote.quantity} units of {result.quote.variantName} · {result.saleDate} sale · {result.collectedPercent}% collected on {result.collectionDate}</p>
      <dl className="grid gap-3 sm:grid-cols-3">
        {[["Inventory cost released", result.quote.costReleased], ["Projected sales revenue", result.quote.revenue], ["Gross profit or loss", result.quote.grossProfit],
          ["Expected cash collection", result.expectedCash], ["Cash added to plan after tax", result.cashForPlanning], ["Cash beyond forecast window", result.impact.proceedsOutside]]
          .map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd className="font-semibold">{fmt(value ?? null)}</dd></div>)}
      </dl>
      {result.quote.checkoutApprovalRequired && <p className="text-sm text-muted-foreground">The proposed price requires checkout approval under existing pricing rules.</p>}
    </CardContent></Card>}
    <Card><CardHeader><CardTitle>Daily cash impact</CardTitle></CardHeader><CardContent className="space-y-3">
      {cases.length > 1 && <label className="grid max-w-80 gap-1 text-sm">Cash path<select className={selectStyle} value={active.key} onChange={(event) => { setWhich(event.target.value); setPage(1); }}>
        {cases.map((caseRow) => <option key={caseRow.key} value={caseRow.key}>{caseRow.name}</option>)}
      </select></label>}
      {plot.length > 0 && <ReportTrendChart data={plot} xKey="date" lines={lines} height={260} formatValue={fmt} />}
      <ReportTable data={active.impact.daily.slice((validPage - 1) * 14, validPage * 14)} keyExtractor={(row) => row.date}
        page={validPage} limit={14} total={active.impact.daily.length} onPageChange={setPage} emptyMessage="Verified available cash is required for a daily cash path."
        columns={[
          { key: "date", header: "Date", render: (row) => row.date }, { key: "in", header: "Forecast receipts", render: (row) => fmt(row.inflow) },
          { key: "out", header: "Forecast payments", render: (row) => fmt(row.outflow) }, { key: "held", header: "Held obligations", render: (row) => fmt(row.committed) },
          { key: "paid", header: "Plan payments", render: (row) => fmt(row.payment) }, { key: "recovery", header: "Potential receipts", render: (row) => fmt(row.proceeds) },
          { key: "close", header: "Closing available cash", render: (row) => fmt(row.availableClose) },
          { key: "limit", header: "Capacity from date", render: (row) => fmt(row.capacityFromDate) },
        ]} />
    </CardContent></Card>
  </>;
}

export function FinancialPlanningPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const [search, setSearch] = useSearchParams();
  const requested = search.get("mode");
  const mode: Mode = requested && Object.hasOwn(modes, requested) ? requested as Mode : "purchase";
  return <PageContainer>
    <PageHeader title="Financial Planning" description="Compare payment timing, reserve exposure, and funding needs before committing cash."
      actions={<Link to="/finance/cash-risk" className={linkStyle}>Cash risk and reserve settings</Link>} />
    <nav aria-label="Financial planning areas" className="flex flex-wrap gap-2">
      {Object.entries(modes).map(([key, label]) => <Button key={key} variant={key === mode ? "secondary" : "outline"} aria-pressed={mode === key}
        onClick={() => setSearch(key === "purchase" ? {} : { mode: key })}>{label}</Button>)}
    </nav>
    <PlanningWorkspace key={`${businessId}:${mode}`} businessId={businessId} mode={mode} />
  </PageContainer>;
}

function PlanningWorkspace({ businessId, mode }: { businessId: number | null; mode: Mode }) {
  const kind: PlanningKind = mode === "recovery" ? "purchase" : mode;
  const [horizon, setHorizon] = useState<PlanningRequest["horizon"]>("30");
  const query = useQuery({ queryKey: ["finance", "planning", businessId, kind, horizon], queryFn: () => previewPlanning({ kind, horizon }),
    placeholderData: keepPreviousData });
  const forecast = query.data;
  return <>
    <label className="grid max-w-52 gap-1 text-sm">Forecast horizon<select className={selectStyle} value={horizon}
      onChange={(event) => setHorizon(event.target.value as PlanningRequest["horizon"])}>
      {cashRiskHorizons.map((days) => <option key={days} value={days}>{days} days</option>)}
    </select></label>
    {query.isFetching && <p role="status">Calculating available capacity…</p>}
    {query.isError && <p role="alert" className="text-destructive">{getErrorMessage(query.error)}</p>}
    {forecast && <PlanningForm key={`${forecast.origin}:${forecast.currency}`} mode={mode} baseline={forecast} kind={kind} horizon={horizon} loading={query.isFetching} />}
  </>;
}

function PlanningForm({ mode, baseline, kind, horizon, loading }: {
  mode: Mode; baseline: PlanningPreview; kind: PlanningKind; horizon: PlanningRequest["horizon"]; loading: boolean;
}) {
  const { origin, currency } = baseline;
  const [known, setKnown] = useState<LabeledPayment[]>([]);
  const [benefits, setBenefits] = useState<LabeledPayment[]>([]);
  const [options, setOptions] = useState<PlanOption[]>([{ name: mode === "purchase" ? "Cash price" : mode === "reinvestment" ? "Reinvestment plan" : "Owner withdrawal", payments: [newPayment(origin)] }]);
  const [clearance, setClearance] = useState<(ClearancePlan & { product: string; available: number }) | null>(null);
  const run = useMutation({ mutationFn: previewPlanning });
  const result = run.variables?.horizon === horizon ? run.data ?? baseline : baseline;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request: PlanningRequest = { horizon, kind, currency, knownPayments: known };
    if (mode === "recovery") {
      if (!clearance) return;
      const { product: _product, available: _available, ...input } = clearance;
      request.clearance = input;
    } else {
      request.options = options;
      if (mode === "reinvestment") request.benefits = benefits;
    }
    run.mutate(request);
  }

  return <>
    <Budget data={result} mode={mode} />
    {(mode === "purchase" || mode === "recovery") && <PlanningStockPanel recovery={mode === "recovery"}
      onEstimate={(amount, name) => setOptions((old) => [{ name: name.slice(0, 80), payments: [{ date: origin, amount }] }, ...old.slice(1)])}
      onRecovery={(row) => setClearance({ variantId: row.variantId, locationId: row.locationId, product: row.product, available: row.available,
        quantity: Math.min(1, row.available), unitPrice: "", saleDate: origin, collectionDate: origin, collectedPercent: 100 })} />}
    <Card><CardHeader><CardTitle>{mode === "purchase" ? "Compare supplier payment terms" : mode === "recovery" ? "Clearance assumptions" : `${modes[mode]} payment schedule`}</CardTitle></CardHeader><CardContent>
      <form onSubmit={submit} className="space-y-4">
        <fieldset disabled={run.isPending || loading} className="space-y-4">
          {mode === "recovery" ? clearance ? <div className="grid gap-3 sm:grid-cols-3">
            <h3 className="font-medium sm:col-span-3">{clearance.product} · {clearance.available} available</h3>
            <label className="grid gap-1 text-sm">Expected units sold<Input type="number" min={0.001} step={0.001} max={clearance.available} value={clearance.quantity} required
              onChange={(event) => setClearance({ ...clearance, quantity: Number(event.target.value) })} /></label>
            <label className="grid gap-1 text-sm">Clearance price per unit ({currency})<Input inputMode="decimal" pattern="[0-9]{1,12}(\.[0-9]{1,2})?" required value={clearance.unitPrice}
              onChange={(event) => setClearance({ ...clearance, unitPrice: event.target.value })} /></label>
            <label className="grid gap-1 text-sm">Expected collection (%)<Input type="number" min={0} max={100} required value={clearance.collectedPercent}
              onChange={(event) => setClearance({ ...clearance, collectedPercent: Number(event.target.value) })} /></label>
            <label className="grid gap-1 text-sm">Sale date<Input type="date" min={origin} required value={clearance.saleDate}
              onChange={(event) => setClearance({ ...clearance, saleDate: event.target.value, collectionDate: clearance.collectionDate < event.target.value ? event.target.value : clearance.collectionDate })} /></label>
            <label className="grid gap-1 text-sm">Collection date<Input type="date" min={clearance.saleDate} required value={clearance.collectionDate}
              onChange={(event) => setClearance({ ...clearance, collectionDate: event.target.value })} /></label>
          </div> : <p className="text-sm text-muted-foreground">Select inventory above to model a clearance sale and its cash collection date.</p> : <>
            {mode === "purchase" && <p className="text-sm text-muted-foreground">Enter the quoted cash price and each credit or installment option. Include fees in the payments due.</p>}
            {mode === "reinvestment" && <p className="text-sm text-muted-foreground">Include purchase costs and future operating costs such as rent, payroll, or marketing. Add expected cash benefits separately.</p>}
            {mode === "withdrawal" && <p className="text-sm text-muted-foreground">Model a drawing, capital withdrawal, or distribution using its planned payment dates.</p>}
            {options.map((option, index) => <div className="space-y-2 rounded-md border p-3" key={index}>
              <label className="grid max-w-80 gap-1 text-sm">{mode === "purchase" ? "Supplier option" : "Plan name"}<Input value={option.name} required maxLength={80}
                onChange={(event) => setOptions(options.map((row, i) => i === index ? { ...row, name: event.target.value } : row))} /></label>
              <PaymentEditor currency={currency} date={origin} rows={option.payments} addLabel="Add installment"
                min={1} makePayment={() => newPayment(origin)}
                onChange={(payments) => setOptions(options.map((row, i) => i === index ? { ...row, payments } : row))} />
              {index > 0 && <Button variant="ghost" size="sm" onClick={() => setOptions(options.filter((_, i) => i !== index))}>Remove option</Button>}
            </div>)}
            {mode === "purchase" && <Button variant="outline" disabled={options.length >= 3}
              onClick={() => setOptions([...options, { name: options.length === 1 ? "Supplier credit" : "Alternative terms", payments: [newPayment(origin)] }])}>Add supplier option</Button>}
          </>}
          <details className="space-y-2 rounded-md border p-3 text-sm">
            <summary className="cursor-pointer font-medium">Other known obligations</summary>
            <p className="text-muted-foreground">Add dated tax, loan, or other payments that are missing from the forecast.</p>
            <PaymentEditor currency={currency} date={origin} rows={known} onChange={setKnown} makePayment={() => ({ ...newPayment(origin), label: "" })}
              addLabel="Add known payment" max={20} />
          </details>
          {mode === "reinvestment" && <details className="space-y-2 rounded-md border p-3 text-sm">
            <summary className="cursor-pointer font-medium">Potential future cash benefits</summary>
            <PaymentEditor currency={currency} date={origin} rows={benefits} onChange={setBenefits} makePayment={() => ({ ...newPayment(origin), label: "" })}
              addLabel="Add expected cash receipt" dateLabel="Receipt date" />
          </details>}
        </fieldset>
        <Button type="submit" disabled={run.isPending || loading || (mode === "recovery" && !clearance)}>{run.isPending ? "Calculating…" : mode === "recovery" ? "Estimate cash recovery" : "Evaluate payment plan"}</Button>
        {run.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(run.error)}</p>}
      </form>
    </CardContent></Card>
    <PlanningResults data={result} />
  </>;
}
