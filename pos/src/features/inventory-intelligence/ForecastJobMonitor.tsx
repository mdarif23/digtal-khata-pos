import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/common/StatusBadge";
import { healthTimestamp } from "@/features/inventory-health/inventoryHealth.presentation";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { forecastAlertKinds, getForecastMonitor, refreshLocationForecast, saveForecastJobSettings,
  type ForecastAlertKind, type ForecastJobSettings, type ForecastMonitor } from "./forecastJobs.api";

const labels: Record<ForecastAlertKind, string> = {
  forecast_stockout: "Stockout risk", forecast_replenishment: "Replenishment", forecast_supplier_delay: "Supplier delay",
};

function SettingsForm({ settings, onSave, pending }: {
  settings: ForecastJobSettings; onSave: (settings: ForecastJobSettings) => void; pending: boolean;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    onSave({ enabled: values.has("enabled"), alerts: forecastAlertKinds.filter((kind) => values.has(kind)),
      dailySummary: values.has("dailySummary"), weeklySummary: values.has("weeklySummary"),
      stockoutDays: Number(values.get("stockoutDays")), cooldownHours: Number(values.get("cooldownHours")) });
  }
  return <details className="rounded-md border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Business scheduling and notifications</summary>
    <form className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={submit}>
      <label className="flex items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={settings.enabled} />Scheduled forecast refreshes</label>
      <label className="flex items-center gap-2"><input name="dailySummary" type="checkbox" defaultChecked={settings.dailySummary} />Daily purchasing summary</label>
      <label className="flex items-center gap-2"><input name="weeklySummary" type="checkbox" defaultChecked={settings.weeklySummary} />Weekly inventory summary</label>
      {forecastAlertKinds.map((kind) => <label key={kind} className="flex items-center gap-2">
        <input type="checkbox" name={kind} defaultChecked={settings.alerts.includes(kind)} />{labels[kind]} alerts
      </label>)}
      <label>Stockout alert horizon in days<Input required type="number" name="stockoutDays" min={1} max={14} defaultValue={settings.stockoutDays} /></label>
      <label>Alert cooldown in hours<Input required type="number" name="cooldownHours" min={1} max={168} defaultValue={settings.cooldownHours} /></label>
      <Button type="submit" className="self-end" disabled={pending}>Save job settings</Button>
    </form>
  </details>;
}

function JobHistory({ history, timezone }: Pick<ForecastMonitor, "history" | "timezone">) {
  if (!history.length) return <p className="text-sm text-muted-foreground">No forecast refreshes have run for this location.</p>;
  return <details className="rounded-md border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Recent forecast runs</summary>
    <ul className="mt-2 divide-y">
      {history.map((run) => <li key={run.runId} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <div><p className="font-medium capitalize">{run.source} · {run.status}</p>
          <p className="text-xs text-muted-foreground">{healthTimestamp(run.at, timezone)} · Attempt {run.attempt}</p></div>
        {run.counts && <p className="text-xs text-muted-foreground">{run.counts.forecasted} of {run.counts.scanned} variants forecasted · {run.counts.stockouts} stockout risks
          {run.counts.replenishment === null ? "" : ` · ${run.counts.replenishment} replenishments · ${run.counts.supplierDelays} late orders`}</p>}
      </li>)}
    </ul>
  </details>;
}

export function ForecastJobMonitor({ locationId, scopeKey }: { locationId: number; scopeKey: string }) {
  const permissions = useSessionStore((state) => state.permissions);
  const canManage = permissions.includes("*") || permissions.includes("settings.edit");
  const client = useQueryClient();
  const queryKey = ["inventory-intelligence", scopeKey, "forecast-jobs", locationId];
  const refresh = useMutation({
    mutationFn: () => refreshLocationForecast(locationId),
    onSettled: () => client.invalidateQueries({ queryKey: ["inventory-intelligence", scopeKey] }),
  });
  const save = useMutation({ mutationFn: (settings: ForecastJobSettings) => saveForecastJobSettings(locationId, settings),
    onSuccess: () => client.invalidateQueries({ queryKey: ["inventory-intelligence", scopeKey, "forecast-jobs"] }) });
  const query = useQuery({ queryKey, queryFn: ({ signal }) => getForecastMonitor(locationId, signal), retry: false,
    refetchInterval: (state) => refresh.isPending || state.state.data?.running ? 3_000 : 30_000 });
  const data = query.data;
  return <Card className="gap-4 p-4 shadow-none">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">Forecast jobs and alerts</h2>
      {canManage && <Button variant="outline" size="sm" disabled={refresh.isPending || data?.running || !data}
        onClick={() => refresh.mutate()}>{refresh.isPending || data?.running ? "Refresh in progress" : "Refresh location forecasts"}</Button>}
    </div>
    {query.isPending && <p role="status" className="text-sm">Loading forecast jobs…</p>}
    {(query.error || refresh.error || save.error) && <p role="alert" className="text-sm text-destructive">{getErrorMessage(query.error ?? refresh.error ?? save.error)}</p>}
    {data && <>
      <div className="space-y-1 text-sm">
        <p>{data.schedulerEnabled && data.settings.enabled ? `Scheduled every six hours in ${data.timezone}` : "Automatic refreshes are paused."}</p>
        <p className="text-muted-foreground">{data.lastCompletedAt ? `Last successful refresh ${healthTimestamp(data.lastCompletedAt, data.timezone)}` : "Awaiting the first successful refresh."}</p>
        {data.history[0] && ["failed", "interrupted"].includes(data.history[0].status) &&
          <p className="text-destructive">The latest run {data.history[0].status === "failed" ? "failed" : "was interrupted"}. See recent runs for details.</p>}
      </div>
      {data.alerts.length ? <ul className="divide-y rounded-md border">
        {data.alerts.map((alert) => <li key={`${alert.kind}:${alert.subject}`} className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2"><StatusBadge tone={alert.severity === "critical" ? "danger" : "warning"}>{labels[alert.kind]}</StatusBadge>
              <span className="break-words font-medium">{alert.title}</span></div>
            <p>{alert.detail}</p>
            <p className="text-xs text-muted-foreground">Last checked {healthTimestamp(alert.observedAt, data.timezone)}</p>
          </div>
          {alert.variantId && <Link className={buttonVariants({ variant: "outline", size: "sm" })}
            to={`/inventory-intelligence/variants/${alert.variantId}?branch=${locationId}`}>Open forecast</Link>}
          {alert.purchaseNumber && <Link className={buttonVariants({ variant: "outline", size: "sm" })}
            to={`/purchases-list?q=${encodeURIComponent(alert.purchaseNumber)}`}>Find purchase order</Link>}
        </li>)}
      </ul> : <p className="text-sm text-muted-foreground">No active forecast alerts at this location.</p>}
      <JobHistory history={data.history} timezone={data.timezone} />
      {canManage && <SettingsForm key={JSON.stringify(data.settings)} settings={data.settings} onSave={save.mutate} pending={save.isPending} />}
    </>}
  </Card>;
}
