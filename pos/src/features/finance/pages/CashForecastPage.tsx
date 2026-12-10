import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { ReportTable, type ReportColumn } from "@/features/reports/components/ReportTable";
import { ReportTrendChart } from "@/features/reports/components/ReportChart";
import { getErrorMessage } from "@/utils/getErrorMessage";
import {
  backtestCashSales, compareForecastSnapshot, fetchCashForecast, fetchForecastSnapshot, fetchForecastSnapshots,
  forecastHorizons, saveForecastSnapshot, type ErrorMetrics, type ForecastEvent, type ForecastHorizon, type ForecastRow,
} from "../finance.forecast.api";

import { useScopedFinanceKey } from "../hooks/useFinance";
import { createRequestUuid } from "@/lib/createRequestUuid";
const field = "min-h-9 rounded-md border border-input bg-background px-2 text-sm";
const projections = { opening: "Opening cash", inflow: "Inflows", outflow: "Outflows", net: "Net movement", closing: "Closing cash" } as const;
const exclusions: Record<string,string> = {
  undated: "Timing unavailable", past_due: "Due by the cutoff or estimated in the past",
  awaiting_verification: "Pending verification", purchase_commitment: "Unreceived purchase commitments",
  other_currency: "Different currency", outside_horizon: "Estimated outside this horizon",
};
const horizonLabel = (value: ForecastHorizon) => value === "12m" ? "12 months" : `${value} days`;
const currencyAmount = (value: string | null, currency: string) => value === null ? "—" :
  new Intl.NumberFormat("en-BD",{ style:"currency", currency }).format(Number(value));

function metricsLine(metrics: ErrorMetrics | null, currency: string) {
  if (!metrics) return "No complete days scored.";
  return `MAE ${currencyAmount(metrics.mae,currency)} · Bias ${currencyAmount(metrics.bias,currency)} · WAPE ${metrics.wapePercent === null ? "—" : `${metrics.wapePercent}%`}`;
}

export function CashForecastPage() {
  const key = useScopedFinanceKey(["finance", "forecast"]);
  const [horizon,setHorizon] = useState<ForecastHorizon>("30");
  const [group,setGroup] = useState<"daily" | "monthly">("daily");
  const [selected,setSelected] = useState<number | null>(null);
  const [beforeId,setBeforeId] = useState<number>();
  const [eventDate,setEventDate] = useState("");
  const saveAttempt = useRef<{ horizon: ForecastHorizon; id: string }>(null);
  const client = useQueryClient();
  const preview = useQuery({ queryKey: [...key,"live",horizon], queryFn: () => fetchCashForecast(horizon), enabled: selected === null });
  const saved = useQuery({ queryKey: [...key,"snapshot",selected], queryFn: () => fetchForecastSnapshot(selected!), enabled: selected !== null });
  const snapshots = useQuery({ queryKey: [...key,"snapshots",beforeId], queryFn: () => fetchForecastSnapshots(beforeId),
    enabled: preview.isSuccess || selected !== null });
  const comparison = useQuery({ queryKey: [...key,"comparison",selected], queryFn: () => compareForecastSnapshot(selected!), enabled: selected !== null });
  const backtest = useQuery({ queryKey: [...key,"backtest"], queryFn: backtestCashSales, enabled: false });
  const save = useMutation({
    mutationFn: () => {
      if (saveAttempt.current?.horizon !== horizon) saveAttempt.current = { horizon, id: createRequestUuid() };
      return saveForecastSnapshot(horizon,saveAttempt.current.id);
    },
    onSuccess: async (snapshot) => {
      saveAttempt.current = null;
      client.setQueryData([...key,"snapshot",snapshot.id],snapshot);
      setSelected(snapshot.id);
      setBeforeId(undefined);
      setEventDate("");
      await client.invalidateQueries({ queryKey: [...key,"snapshots"] });
    },
  });
  const current = selected === null ? preview : saved;
  const data = selected === null ? preview.data : saved.data?.forecast;
  const format = (value: string | null, currency = data?.currency ?? "BDT") => currencyAmount(value,currency);
  const displayed = group === "daily" ? data?.daily.map((row) => ({ ...row,label: row.date })) :
    data?.monthly.map((row) => ({ ...row,label: `${row.from} – ${row.to}` }));
  const projectionColumns: ReportColumn<ForecastRow & { label: string }>[] = [
    { key:"label", header:"Period", render:(row) => row.label },
    ...Object.entries(projections).map(([id,header]) => ({
      key: id, header, render: (row: ForecastRow) => format(row[id as keyof ForecastRow]), className: "tabular-nums",
    })),
  ];
  const eventColumns: ReportColumn<ForecastEvent>[] = [
    { key:"date",header:"Date",render:(row) => row.date },
    { key:"reference",header:"Source",render:(row) => <div><div className="font-medium">{row.reference}</div><div className="text-sm text-muted-foreground">{row.basis}</div></div> },
    { key:"confidence",header:"Classification",className:"capitalize",render:(row) => row.confidence },
    { key:"amount",header:"Amount",render:(row) => `${row.direction === "in" ? "+" : "−"}${format(row.amount)}`,className:"tabular-nums" },
  ];
  const chart = (displayed ?? []).map((row,index) => ({
    period: group === "daily" ? row.label : data?.monthly[index]?.month ?? row.label,
    opening: Number(row.opening), closing: Number(row.closing),
  }));
  const visibleEvents = data?.events.filter((event) => !eventDate || event.date === eventDate) ?? [];

  return <PageContainer>
    <PageHeader title="Cash Flow Forecast" description="Consolidated projections from recorded cash and scheduled obligations."
      actions={<Link to="/finance/calendar" className="text-sm underline underline-offset-4">Financial calendar</Link>} />
    <Card><CardContent className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">Forecast horizon<select className={field} value={horizon} onChange={(e) => {
        setHorizon(e.target.value as ForecastHorizon); setSelected(null); setEventDate(""); save.reset();
      }}>
        {forecastHorizons.map((item) => <option value={item} key={item}>{horizonLabel(item)}</option>)}
      </select></label>
      <label className="grid gap-1 text-sm">Saved forecast<select className={field} value={selected ?? ""} onChange={(e) => {
        setSelected(e.target.value ? Number(e.target.value) : null); setEventDate(""); save.reset();
      }}>
        <option value="">Live forecast</option>
        {selected && !snapshots.data?.some((row) => row.id === selected) && <option value={selected}>Snapshot #{selected}</option>}
        {snapshots.data?.map((row) => <option key={row.id} value={row.id}>#{row.id} · {row.originDate} · {horizonLabel(row.horizon)}</option>)}
      </select></label>
      {snapshots.data?.length === 30 && <Button type="button" variant="outline" onClick={() => setBeforeId(snapshots.data?.at(-1)?.id)}>Older snapshots</Button>}
      {beforeId !== undefined && <Button type="button" variant="ghost" onClick={() => setBeforeId(undefined)}>Latest snapshots</Button>}
      {selected === null && <Button type="button" disabled={!data || data.opening === null || save.isPending} onClick={() => save.mutate()}>
        {save.isPending ? "Saving…" : "Generate and save snapshot"}
      </Button>}
    </CardContent></Card>
    {current.isPending && <p role="status">Loading cash forecast…</p>}
    {current.isError && <p role="alert">{getErrorMessage(current.error)}</p>}
    {save.isError && <p role="alert">{getErrorMessage(save.error)}</p>}
    {snapshots.isError && <p role="alert">Saved forecasts could not be loaded.</p>}
    {data && <>
      <Card><CardHeader><CardTitle className="text-base">Forecast confidence</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
        <p><strong className="capitalize">{data.confidence.level}</strong> · {data.from} to {data.to} · {data.timezone}</p>
        <p>Cutoff {new Date(data.cutoffAt).toLocaleString(undefined,{ timeZone:data.timezone })} · Model {data.modelVersion}</p>
        <p>{data.confidence.historyDays} training days · {data.confidence.activeSalesDays} with cash sales · {data.confidence.collections.samples} collection timing samples · {data.confidence.supplierPayments.samples} supplier timing samples</p>
        {data.confidence.reasons.length > 0 && <ul className="list-disc space-y-1 pl-5">{data.confidence.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
        <details><summary className="cursor-pointer font-medium">Forecast assumptions</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">{data.assumptions.map((assumption) => <li key={assumption}>{assumption}</li>)}</ul>
        </details>
      </CardContent></Card>
      {displayed && displayed.length > 0 && <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <CardTitle className="text-base">Projected cash balances</CardTitle>
          <div className="flex gap-1">{(["daily","monthly"] as const).map((item) => <Button key={item} type="button" size="sm"
            variant={group === item ? "secondary" : "ghost"} className="capitalize" aria-pressed={group === item}
            onClick={() => setGroup(item)}>{item}</Button>)}</div>
        </CardHeader>
        <CardContent className="space-y-4">
          <ReportTrendChart data={chart} xKey="period" lines={[
            { key:"closing", name:"Projected closing cash", color:"var(--chart-1)", isCurrency:data.currency === "BDT" },
          ]} />
          <ReportTable columns={projectionColumns} data={displayed} keyExtractor={(row) => row.label} emptyMessage="No projections for this period." />
        </CardContent>
      </Card>}
      <Card><CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle className="text-base">Forecast events</CardTitle>
        <label className="flex items-center gap-2 text-sm">Event date<Input type="date" value={eventDate} min={data.from} max={data.to} onChange={(e) => setEventDate(e.target.value)} /></label>
      </CardHeader><CardContent>
        <ReportTable columns={eventColumns} data={visibleEvents} keyExtractor={(row) => row.id} emptyMessage="No events in this view." />
      </CardContent></Card>
      {data.excluded.length > 0 && <Card><CardHeader><CardTitle className="text-base">Amounts outside the projection</CardTitle></CardHeader>
        <CardContent><ul className="space-y-2 text-sm">{data.excluded.map((row) => <li key={`${row.reason}:${row.currency}:${row.direction}`}>
          {exclusions[row.reason] ?? row.reason} · {row.count} {row.direction === "in" ? "incoming" : "outgoing"} · {format(row.amount,row.currency)}
        </li>)}</ul></CardContent>
      </Card>}
    </>}
    {selected !== null && <Card><CardHeader><CardTitle className="text-base">Snapshot versus actuals</CardTitle></CardHeader>
      <CardContent className="space-y-2">
        {comparison.isPending && <p role="status">Loading actuals…</p>}
        {comparison.isError && <p role="alert">{getErrorMessage(comparison.error)}</p>}
        {comparison.data?.status === "pending" && <p>Actuals appear after the first forecast day closes.</p>}
        {comparison.data?.status === "unavailable" && <p>Reconciled ledger actuals are unavailable for this snapshot.</p>}
        {comparison.data?.metrics && <>
          <p className="text-sm">Scored through {comparison.data.rows.at(-1)?.date}. Positive bias means the forecast was higher than actuals.</p>
          <ul className="space-y-1 text-sm">
            <li>Closing cash · {metricsLine(comparison.data.metrics.closing,data?.currency ?? "BDT")}</li>
            <li>Inflows · {metricsLine(comparison.data.metrics.inflow,data?.currency ?? "BDT")}</li>
            <li>Outflows · {metricsLine(comparison.data.metrics.outflow,data?.currency ?? "BDT")}</li>
          </ul>
          <ReportTable data={comparison.data.rows} keyExtractor={(row) => row.date} columns={[
            { key:"date",header:"Date",render:(row) => row.date },
            { key:"forecastInflow",header:"Forecast inflow",render:(row) => format(row.forecastInflow) },
            { key:"actualInflow",header:"Actual inflow",render:(row) => format(row.actualInflow) },
            { key:"forecastOutflow",header:"Forecast outflow",render:(row) => format(row.forecastOutflow) },
            { key:"actualOutflow",header:"Actual outflow",render:(row) => format(row.actualOutflow) },
            { key:"forecastClosing",header:"Forecast closing",render:(row) => format(row.forecastClosing) },
            { key:"actualClosing",header:"Actual closing",render:(row) => format(row.actualClosing) },
            { key:"closingError",header:"Closing error",render:(row) => format(row.closingError) },
          ]} emptyMessage="No completed forecast days." />
        </>}
      </CardContent>
    </Card>}
    <Card><CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
      <CardTitle className="text-base">POS cash sales backtest</CardTitle>
      <Button type="button" variant="outline" disabled={backtest.isFetching || (!data && current.isError)}
        onClick={() => void backtest.refetch()}>{backtest.isFetching ? "Running…" : "Run backtest"}</Button>
    </CardHeader><CardContent className="space-y-2 text-sm">
      <p>Historical seven-day windows compare the weekday forecast with a flat average. Each window trains on receipts posted before it starts.</p>
      {backtest.isError && <p role="alert">{getErrorMessage(backtest.error)}</p>}
      {backtest.data && (backtest.data.rows.length ? <>
        <p>{backtest.data.rows.length} days scored through {backtest.data.actualThrough}.</p>
        <p>Weekday model · {metricsLine(backtest.data.weekday,backtest.data.currency)}</p>
        <p>Flat-average baseline · {metricsLine(backtest.data.baseline,backtest.data.currency)}</p>
        <ReportTable data={backtest.data.rows} keyExtractor={(row) => row.date} columns={[
          { key:"origin",header:"Training through",render:(row) => row.origin },
          { key:"date",header:"Scored date",render:(row) => row.date },
          { key:"weekday",header:"Weekday model",render:(row) => format(row.weekday,backtest.data?.currency) },
          { key:"baseline",header:"Flat average",render:(row) => format(row.baseline,backtest.data?.currency) },
          { key:"actual",header:"Actual POS cash sales",render:(row) => format(row.actual,backtest.data?.currency) },
        ]} emptyMessage="No completed backtest windows." />
      </> : <p>There is insufficient recorded sales history to score a seven-day window.</p>)}
    </CardContent></Card>
  </PageContainer>;
}
