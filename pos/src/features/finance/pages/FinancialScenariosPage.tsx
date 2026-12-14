import { useEffect, useRef, useState, type FormEvent } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ReportTrendChart } from "@/features/reports/components/ReportChart";
import { ReportTable, type ReportColumn } from "@/features/reports/components/ReportTable";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { ScenarioInputs } from "../components/ScenarioInputs";
import { listScenarios, movementNames, previewScenarios, saveScenario, type ScenarioPreview, type ScenarioRequest, type ScenarioResult } from "../finance.scenario.api";

const seriesColors = ["#2563eb", "#059669", "#dc2626", "#7c3aed", "#b45309", "#0e7490", "#be185d"];
const selectClass = "min-h-9 rounded-md border border-input bg-background px-2 text-sm";
const money = (amount: string | null, currency: string) => amount === null ? "—" : `${currency} ${amount}`;
const amountDelta = (value: string | null, baseline: string | null) => {
  if (value === null || baseline === null) return null;
  const cents = (amount: string) => BigInt(amount.replace(".", ""));
  const change = cents(value) - cents(baseline);
  const absolute = change < 0n ? -change : change;
  return `${change < 0n ? "-" : change > 0n ? "+" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
};

function Comparisons({ data }: { data: ScenarioPreview }) {
  const baseline = data.scenarios[0]!;
  const metrics: { label: string; value: (row: ScenarioResult) => string | number }[] = [
    { label: "Closing recorded cash", value: (row) => money(row.daily.at(-1)?.closing ?? null, data.currency) },
    { label: "Closing liquidity balance", value: (row) => money(row.closingCash, data.currency) },
    { label: "Closing liquidity change vs baseline", value: (row) => money(amountDelta(row.closingCash, baseline.closingCash), data.currency) },
    { label: "Minimum liquidity balance", value: (row) => money(row.shortage.minimumBalance, data.currency) },
    { label: "Total inflows", value: (row) => money(row.inflow, data.currency) },
    { label: "Total outflows", value: (row) => money(row.outflow, data.currency) },
    { label: "Additional commitments", value: (row) => money(row.additionalCommitments, data.currency) },
    { label: "First shortage date", value: (row) => row.shortage.firstDate ?? (row.closingCash === null ? "Unavailable" : "None in window") },
    { label: "Maximum funding gap to zero", value: (row) => money(row.shortage.maxFundingGap, data.currency) },
    { label: "First reserve breach", value: (row) => row.reserve.firstBreachDate ?? (row.reserve.daysBelowReserve === null ? "Unavailable" : "None in window") },
    { label: "Days below reserve", value: (row) => row.reserve.daysBelowReserve ?? "—" },
    { label: "Minimum reserve coverage", value: (row) => row.reserve.minimumCoveragePercent === null ? "—" : `${row.reserve.minimumCoveragePercent}%` },
    { label: "Maximum funding gap to reserve", value: (row) => money(row.reserve.maxFundingGap, data.currency) },
  ];
  return <Card><CardHeader><CardTitle>Scenario comparison</CardTitle></CardHeader><CardContent className="space-y-3">
    <p className="text-sm text-muted-foreground">
      {data.from} to {data.to} · {data.timezone} · {baseline.confidence.level} forecast confidence
      {baseline.reserve.target !== null && ` · Reserve target ${money(baseline.reserve.target, data.currency)}`}
    </p>
    {baseline.confidence.reasons.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
      {baseline.confidence.reasons.map((reason) => <li key={reason}>{reason}</li>)}
    </ul>}
    <ReportTable columns={[{ key: "label", header: "Metric", render: (row) => row.label }, ...data.scenarios.map((scenario) => ({
      key: scenario.key, header: scenario.label, render: (row: (typeof metrics)[number]) => row.value(scenario), className: "tabular-nums",
    }))]} data={metrics} keyExtractor={(row) => row.label} />
  </CardContent></Card>;
}

function CashPaths({ data }: { data: ScenarioPreview }) {
  const [reserveView, setReserveView] = useState(false);
  const [monthly, setMonthly] = useState(false);
  const [selected, setSelected] = useState("baseline");
  const [page, setPage] = useState(1);
  const baseline = data.scenarios[0]!;
  const detail = data.scenarios.find((row) => row.key === selected) ?? baseline;
  const reserveTarget = baseline.reserve.target;
  const showReserve = reserveView && data.availableOpening !== null;
  const showTarget = showReserve && reserveTarget !== null;
  const balanceKey = showReserve ? "availableClosing" : "cashClosing";
  const series = data.scenarios.map((row, index) => ({ key: row.key, name: row.label, color: seriesColors[index]! }));
  if (showTarget) series.push({ key: "reserve", name: "Reserve target", color: "#475569" });
  const plot = baseline.daily.map((row, index) => ({ date: row.date,
    ...Object.fromEntries(data.scenarios.map((scenario) => [scenario.key, Number(scenario.daily[index]![balanceKey])])),
    ...(showTarget && { reserve: Number(reserveTarget) }),
  }));
  if (plot.length && data.recordedOpening !== null) {
    const opening = showReserve ? Number(data.availableOpening) : Math.min(Number(data.recordedOpening), Number(data.availableOpening ?? data.recordedOpening));
    plot.unshift({ date: data.origin, ...Object.fromEntries(data.scenarios.map((scenario) => [scenario.key, opening])),
      ...(showTarget && { reserve: Number(reserveTarget) }) });
  }
  const track = monthly ? detail.monthly.map((row) => ({ ...row, label: `${row.from} – ${row.to}` })) : detail.daily.map((row) => ({ ...row, label: row.date }));
  const limit = 14;
  const currentPage = Math.min(page, Math.max(1, Math.ceil(track.length / limit)));
  const columns: ReportColumn<(typeof track)[number]>[] = [
    { key: "period", header: "Period", render: (row) => row.label },
    { key: "inflow", header: "Inflow", render: (row) => money(row.inflow, data.currency) },
    { key: "outflow", header: "Outflow", render: (row) => money(row.outflow, data.currency) },
    { key: "net", header: "Net", render: (row) => money(row.net, data.currency) },
    { key: "recorded", header: "Closing recorded cash", render: (row) => money(row.closing, data.currency) },
    { key: "cash", header: "Closing liquidity", render: (row) => money(row.cashClosing, data.currency) },
    { key: "available", header: "Closing available cash", render: (row) => money(row.availableClosing, data.currency) },
  ];
  return <Card><CardHeader><CardTitle>Projected cash balance paths</CardTitle></CardHeader><CardContent className="space-y-4">
    {plot.length > 0 && <>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" aria-pressed={!showReserve} onClick={() => setReserveView(false)}>Closing liquidity</Button>
        <Button size="sm" variant="outline" aria-pressed={showReserve} disabled={data.availableOpening === null} onClick={() => setReserveView(true)}>
          {reserveTarget === null ? "Available cash" : "Available cash and reserve"}
        </Button>
      </div>
      <ReportTrendChart data={plot} xKey="date" lines={series} formatValue={(value) => `${data.currency} ${value.toLocaleString("en-BD", { minimumFractionDigits: 2 })}`} />
      <p className="text-sm text-muted-foreground">Shortage checks start with the lower of recorded and verified available cash when both are known. Reserve checks use available cash. Each path applies the scenario’s daily net cash movements.</p>
    </>}
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">Scenario details
        <select className={selectClass} value={detail.key} onChange={(event) => setSelected(event.target.value)}>
          {data.scenarios.map((row) => <option key={row.key} value={row.key}>{row.label}</option>)}
        </select>
      </label>
      <Button variant="outline" aria-pressed={!monthly} onClick={() => { setMonthly(false); setPage(1); }}>Daily</Button>
      <Button variant="outline" aria-pressed={monthly} onClick={() => { setMonthly(true); setPage(1); }}>Monthly</Button>
    </div>
    <ReportTable columns={columns} data={track.slice((currentPage - 1) * limit, currentPage * limit)} keyExtractor={(row) => row.label}
      page={currentPage} limit={limit} total={track.length} onPageChange={setPage} emptyMessage="Balance paths require a recorded opening balance." />
  </CardContent></Card>;
}

function AppliedAssumptions({ data }: { data: ScenarioPreview }) {
  return <Card><CardHeader><CardTitle>Assumptions and timing</CardTitle></CardHeader><CardContent className="space-y-3">
    <p className="text-sm text-muted-foreground">Sales changes apply to estimated new POS cash receipts. Earlier collections are capped at the first forecast day. Presets keep scheduled payments at their forecast dates and amounts.</p>
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {data.scenarios.map(({ key, label, assumptions, outside, ignored }) => <div key={key} className="space-y-2 rounded-md border p-3 text-sm">
        <h3 className="font-medium">{label}</h3>
        <dl className="grid grid-cols-2 gap-1">
          <dt>Cash sales</dt><dd>{assumptions.salesChangePercent}% change</dd>
          <dt>Customer collections</dt><dd>{assumptions.collectionShiftDays === 0 ? "As forecast" : `${Math.abs(assumptions.collectionShiftDays)} days ${assumptions.collectionShiftDays < 0 ? "earlier" : "later"}`}</dd>
          <dt>Settlements</dt><dd>{assumptions.settlementDelayDays === 0 ? "As forecast" : `${assumptions.settlementDelayDays} days later`}</dd>
        </dl>
        {assumptions.movements.length > 0 && <ul className="space-y-1 text-muted-foreground">{assumptions.movements.map((row, index) =>
          <li key={index}>{movementNames[row.kind]} · {row.date} · {money(row.amount, data.currency)}{row.note && ` · ${row.note}`}</li>)}</ul>}
        {assumptions.supplierReschedules.length > 0 && <ul className="space-y-1 text-muted-foreground">{assumptions.supplierReschedules.map((row) =>
          <li key={row.id}>{data.supplierPayments.find((payment) => payment.id === row.id)?.title ?? row.id} · {row.originalDate} → {row.agreedDate}</li>)}</ul>}
        {outside.count > 0 && <p className="text-muted-foreground">{outside.count} scenario flows outside the window · {money(outside.inflow, data.currency)} in · {money(outside.outflow, data.currency)} out</p>}
        {ignored.map((message) => <p key={message} className="text-muted-foreground">{message}</p>)}
      </div>)}
    </div>
  </CardContent></Card>;
}

export function FinancialScenariosPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const [params] = useSearchParams();
  const raw = params.get("salesChange") ?? "";
  const amount = /^-?\d{1,3}$/.test(raw) ? Number(raw) : null;
  const salesChange = amount !== null && amount >= -100 && amount <= 500 ? amount : undefined;
  return <ScenarioWorkspace key={`${businessId}:${salesChange}`} businessId={businessId} salesChange={salesChange} />;
}

function ScenarioWorkspace({ businessId, salesChange }: { businessId: number | null; salesChange: number | undefined }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [request, setRequest] = useState<ScenarioRequest>({ horizon: "30", savedIds: [], ...(salesChange === undefined ? {} : {
    custom: { salesChangePercent: salesChange, collectionShiftDays: 0, settlementDelayDays: 0, movements: [], supplierReschedules: [] },
  }) });
  const attempt = useRef<{ input: string; id: string }>(null);
  const savedKey = ["finance", "scenarios", businessId, "saved"] as const;
  const saved = useInfiniteQuery({ queryKey: savedKey, initialPageParam: null as number | null, queryFn: ({ pageParam }) => listScenarios(pageParam),
    getNextPageParam: (page) => page.nextBefore });
  const preview = useQuery({ queryKey: ["finance", "scenarios", businessId, "preview", request], queryFn: () => previewScenarios(request) });
  const data = preview.data;
  const save = useMutation({ mutationFn: saveScenario, onSuccess: async () => {
    attempt.current = null;
    setName("");
    await client.invalidateQueries({ queryKey: savedKey });
  } });
  const rows = saved.data?.pages.flatMap((page) => page.rows) ?? [];

  function saveCustom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || !request.custom || !name.trim()) return;
    const input = { name: name.trim(), currency: data.currency, horizon: request.horizon, assumptions: request.custom };
    const fingerprint = JSON.stringify(input);
    if (attempt.current?.input !== fingerprint) attempt.current = { input: fingerprint, id: crypto.randomUUID() };
    save.mutate({ ...input, requestId: attempt.current.id });
  }

  return <PageContainer>
    <PageHeader title="Financial Scenarios" description="Compare hypothetical cash movements and reserve impact using the latest forecast."
      actions={<Link to="/finance/cash-risk" className="text-sm underline underline-offset-4">Cash risk and reserve settings</Link>} />
    {preview.isFetching && <p role="status" className="text-sm">Calculating scenarios…</p>}
    {preview.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(preview.error)}</p>}
    {(data || preview.isError) && <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={preview.isFetching} onClick={() => void preview.refetch()}>Refresh forecast</Button>
      {preview.isError && (request.custom || request.savedIds.length > 0) && <Button variant="outline"
        disabled={preview.isFetching} onClick={() => setRequest({ horizon: request.horizon, savedIds: [] })}>Reload baseline</Button>}
    </div>}
    {saved.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(saved.error)}</p>}
    <ScenarioEditor data={data} saved={rows} salesChange={salesChange} running={preview.isFetching} onRun={(next) => {
      save.reset();
      if (JSON.stringify(next) === JSON.stringify(request)) void preview.refetch();
      else setRequest(next);
    }} />
    {saved.hasNextPage && <Button variant="outline" onClick={() => void saved.fetchNextPage()} disabled={saved.isFetchingNextPage}>Load more saved scenarios</Button>}
    {data && <Comparisons data={data} />}
    {data && request.custom && <Card><CardHeader><CardTitle>Save custom assumptions</CardTitle></CardHeader><CardContent>
      <form onSubmit={saveCustom} className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">Scenario name<Input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required /></label>
        <Button type="submit" disabled={save.isPending || preview.isFetching}>Save compared scenario</Button>
        {save.isSuccess && <p role="status" className="text-sm">Scenario saved.</p>}
        {save.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(save.error)}</p>}
      </form>
      <p className="mt-2 text-sm text-muted-foreground">Saved assumptions can be compared again using the latest forecast.</p>
    </CardContent></Card>}
    {data && <><CashPaths data={data} /><AppliedAssumptions data={data} /></>}
  </PageContainer>;
}

function ScenarioEditor({ data, saved, running, onRun, salesChange }: {
  data: ScenarioPreview | undefined; saved: Parameters<typeof ScenarioInputs>[0]["saved"]; running: boolean; onRun: (request: ScenarioRequest) => void;
  salesChange: number | undefined;
}) {
  const [last, setLast] = useState(data);
  useEffect(() => { if (data) setLast(data); }, [data]);
  const forecast = data ?? last;
  return forecast ? <ScenarioInputs key={forecast.currency} data={forecast} saved={saved} running={running} onRun={onRun} salesChange={salesChange ?? 0} /> : null;
}
