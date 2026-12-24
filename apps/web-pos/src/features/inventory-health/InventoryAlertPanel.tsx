import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { alertLabels, getAlertSettings, getInventoryAlerts, saveAlertSettings, type AlertKind, type AlertSettings } from "./inventoryMonitoring.api";
import type { LocationScope } from "./inventoryHealth.api";

const numericFields = [
  ["cooldownHours", "Cooldown (hours)", 1, 720, 1],
  ["highValue", "High-value slow stock threshold (business currency)", 0.01, 1e12, 0.01],
  ["capitalIncreasePercent", "Dead stock capital increase (%)", 0.01, 500, 0.01],
  ["coverageDays", "Overstock coverage target (days)", 7, 365, 1],
  ["expiryDays", "Upcoming expiry window (days)", 1, 90, 1],
  ["scoreDrop", "Health score drop (points)", 1, 100, 1],
] as const;

function AlertForm({ settings, scopeKey, owner }: { settings: AlertSettings; scopeKey: string; owner: boolean }) {
  const [enabled, setEnabled] = useState(settings.enabled);
  const [summary, setSummary] = useState(settings.summary);
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: saveAlertSettings,
    onSuccess: (data) => {
      queryClient.setQueryData(["inventory-health-monitor", scopeKey, "settings"], data);
      void queryClient.invalidateQueries({ queryKey: ["inventory-health-monitor"], predicate: (query) => query.queryKey[2] === "alerts" });
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const numbers = Object.fromEntries(numericFields.map(([key]) => [key, Number(values.get(key))]));
    save.mutate({ ...settings, ...numbers, enabled, summary,
      emailSummary: owner ? summary !== "off" && values.get("emailSummary") === "on" : settings.emailSummary });
  }

  return <form className="space-y-4" onSubmit={submit}>
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Notify for</legend>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {(Object.keys(alertLabels) as AlertKind[]).map((kind) => <label key={kind} className="flex items-center gap-2 rounded-md border p-2 text-sm">
          <input type="checkbox" checked={enabled.includes(kind)} onChange={(event) =>
            setEnabled((current) => event.target.checked ? [...current, kind] : current.filter((item) => item !== kind))} />
          {alertLabels[kind]}
        </label>)}
      </div>
    </fieldset>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {numericFields.map(([key, label, min, max, step]) => <label key={key} className="grid gap-1 text-sm">
        {label}<Input name={key} type="number" min={min} max={max} step={step} required defaultValue={settings[key]} />
      </label>)}
    </div>
    <label className="grid max-w-xs gap-1 text-sm">In-app summary
      <select className="rounded-md border bg-background p-2" value={summary} onChange={(event) => {
        const value = event.target.value;
        if (value === "off" || value === "daily" || value === "weekly") setSummary(value);
      }}>
        <option value="off">Off</option><option value="daily">Daily</option><option value="weekly">Weekly</option>
      </select>
    </label>
    {owner && <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" name="emailSummary" disabled={summary === "off"} defaultChecked={settings.emailSummary} />
      Email the summary to the verified business owner when email delivery is configured
    </label>}
    <div className="flex flex-wrap items-center gap-3">
      <Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save alert settings"}</Button>
      {save.isSuccess && <p role="status" className="text-sm">Settings saved.</p>}
      {save.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(save.error)}</p>}
    </div>
  </form>;
}

export function InventoryAlertPanel({ scopeKey, locationId, canConfigure, owner, enabled, locations, variantLink }: {
  scopeKey: string; locationId: LocationScope; canConfigure: boolean; owner: boolean; enabled: boolean;
  locations: { id: number; name: string }[]; variantLink: (variantId: number, locationId: number) => string;
}) {
  const query = useQuery({
    queryKey: ["inventory-health-monitor", scopeKey, "alerts", locationId],
    queryFn: ({ signal }) => getInventoryAlerts(locationId, signal), enabled, retry: false,
  });
  const settings = useQuery({
    queryKey: ["inventory-health-monitor", scopeKey, "settings"],
    queryFn: ({ signal }) => getAlertSettings(signal), enabled: enabled && canConfigure, retry: false,
  });
  const names = new Map(locations.map((location) => [location.id, location.name]));
  return <div className="space-y-4">
    <Card>
      <CardHeader>
        <CardTitle>Active alerts</CardTitle>
        <CardDescription>Stock conditions are evaluated daily in the business timezone. Purchase alerts appear when excess stock is ordered.</CardDescription>
      </CardHeader>
      <CardContent>
        {query.isPending ? <p role="status" className="text-sm">Loading stock alerts…</p>
          : query.isError ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(query.error)}</p>
          : !query.data.length ? <p className="text-sm text-muted-foreground">No active alerts for this scope.</p>
          : <ul className="divide-y">
            {query.data.map((alert) => <li key={`${alert.locationId}:${alert.kind}:${alert.subject}`} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">{alertLabels[alert.kind]} · {names.get(alert.locationId) ?? "Location"}</p>
                <p className="text-sm font-semibold">{alert.title}</p>
                <p className="text-sm text-muted-foreground">{alert.detail}</p>
              </div>
              {["expired","upcoming_expiry","recall","quarantine","markdown","claim_due"].includes(alert.kind) && /^\d+$/.test(alert.subject) &&
                <Link className={buttonVariants({ variant: "outline", size: "sm" })}
                  to={`/reports?tab=batch-expiry&locationId=${alert.locationId}&batchId=${alert.subject}`}>Review batch</Link>}
              {alert.variantId && <Link className={buttonVariants({ variant: "outline", size: "sm" })}
                to={variantLink(alert.variantId, alert.locationId)}>View stock</Link>}
            </li>)}
          </ul>}
      </CardContent>
    </Card>
    {canConfigure && <Card>
      <CardHeader><CardTitle>Business alert settings</CardTitle>
        <CardDescription>Choose which conditions to track across branches and how long to wait before notifying again about a changed condition.</CardDescription>
      </CardHeader>
      <CardContent>{settings.isPending ? <p role="status" className="text-sm">Loading settings…</p>
        : settings.isError ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(settings.error)}</p>
        : <AlertForm settings={settings.data} scopeKey={scopeKey} owner={owner} />}</CardContent>
    </Card>}
  </div>;
}
