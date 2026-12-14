import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { healthQuantity, healthMoney, healthTimestamp } from "@/features/inventory-health/inventoryHealth.presentation";
import { getForecastPlanning, removeForecastPlanning, saveForecastPlanning, checkStockBalance,
  type AdjustmentInput, type BalanceInput, type PlanningDetails, type PlanningScope } from "./forecastPlanning.api";
import { addDays, dateLabel } from "./inventoryIntelligence.presentation";

const selectClass = "h-9 w-full rounded-md border bg-background px-2";
const labels = { event: "Seasonal event", override: "Forecast override", launch: "New product assumptions" };
const scopeLabels = { variant: "This variant", category: "This category", location: "All products at this location" };

function AdjustmentForm({ today, onSave, pending }: { today: string; onSave: (input: AdjustmentInput) => void; pending: boolean }) {
  const [kind, setKind] = useState<AdjustmentInput["kind"]>("event");
  const [mode, setMode] = useState<"fixed" | "percent" | "manual">("percent");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const start = String(form.get("start"));
    const end = String(form.get("end"));
    const reason = String(form.get("reason"));
    const value = Number(form.get("value"));
    const dates = { start, end, reason, value };
    if (kind === "event") {
      const previousStart = String(form.get("previousStart") ?? "");
      const previousEnd = String(form.get("previousEnd") ?? "");
      onSave({ ...dates, kind, name: String(form.get("name")),
        scope: form.get("scope") as "variant" | "category" | "location", annual: form.has("annual"),
        ...(previousStart ? { previousStart } : {}), ...(previousEnd ? { previousEnd } : {}) });
    }
    else if (kind === "override") onSave({ ...dates, kind, mode });
    else onSave({ ...dates, kind, safetyUnits: Number(form.get("safety")), minimumUnits: Number(form.get("minimum")),
      initialPurchase: Number(form.get("initial")), reviewDays: Number(form.get("review")) });
  }
  const percent = kind === "event" || kind === "override" && mode === "percent";
  return <form onSubmit={submit} className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
    <label>Adjustment type<select className={selectClass} value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
      {Object.entries(labels).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
    </select></label>
    <label>Start date<Input required name="start" type="date" defaultValue={today} /></label>
    <label>End date<Input required name="end" type="date" defaultValue={addDays(today, 29)} /></label>
    {kind === "event" && <>
      <label>Event name<Input required name="name" minLength={2} maxLength={80} /></label>
      <label>Applies to<select name="scope" className={selectClass}>
        {Object.entries(scopeLabels).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
      </select></label>
      <label className="flex items-center gap-2 self-end py-2">
        <input type="checkbox" name="annual" />Repeat annually on these dates
      </label>
      <label>Prior event start (optional)<Input name="previousStart" type="date" max={addDays(today, -1)} /></label>
      <label>Prior event end (optional)<Input name="previousEnd" type="date" max={addDays(today, -1)} /></label>
    </>}
    {kind === "override" && <label>Override method<select className={selectClass} value={mode}
      onChange={(event) => setMode(event.target.value as typeof mode)}>
      <option value="percent">Percentage change</option><option value="fixed">Add or subtract units per day</option>
      <option value="manual">Set daily demand</option>
    </select></label>}
    <label>{percent ? "Demand change (%)" : kind === "launch" || mode === "manual" ? "Expected units per day" : "Daily unit change"}
      <Input key={`${kind}-${mode}`} required name="value" type="number" step="0.001"
        min={percent ? -100 : kind === "override" && mode === "fixed" ? -1_000_000 : 0} max={percent ? 1000 : 1_000_000} /></label>
    {kind === "launch" && <>
      <label>Initial safety stock<Input required name="safety" type="number" min={0} step="0.001" defaultValue={0} /></label>
      <label>Minimum stock<Input required name="minimum" type="number" min={0} step="0.001" defaultValue={0} /></label>
      <label>Initial order quantity<Input required name="initial" type="number" min={0} step="0.001" defaultValue={0} /></label>
      <label>Purchase review days<Input required name="review" type="number" min={1} max={90} defaultValue={14} /></label>
    </>}
    <label>Reason or planning notes<Input required name="reason" minLength={3} maxLength={180} /></label>
    <Button className="self-end" type="submit" disabled={pending}>Save adjustment</Button>
    {kind === "launch" && <p className="text-xs text-muted-foreground sm:col-span-2">Launch estimates apply until the variant has enough reliable history.</p>}
  </form>;
}

function AppliedAdjustments({ data, editable, pending, remove, unit, timezone }: {
  data: PlanningDetails; editable: boolean; pending: boolean; remove: (id: number) => void; unit: string | null; timezone: string;
}) {
  return <>
    <p className="text-sm">Statistical forecast <strong>{healthQuantity(data.statisticalTotal, unit)}</strong>
      {" · "}Planning forecast <strong>{healthQuantity(data.effectiveTotal, unit)}</strong></p>
    {data.interest && <div className="rounded-md border p-3 text-sm">
      <h3 className="font-medium"><Link to="/demand-tracker" className="underline underline-offset-2">Product Demand Tracker</Link></h3>
      <p>{data.interest.requests} requests · {data.interest.recordedUnits} requested units · {data.interest.interested} marked interested or wants notification
        {" · "}{data.interest.unconfirmed} unconfirmed · {data.interest.withdrawn} withdrawn</p>
      <p className="text-xs text-muted-foreground">Requests inform planning decisions. Only completed sales contribute to sales history.</p>
    </div>}
    {data.rules.length > 0 && <ul className="divide-y rounded-md border">
      {data.rules.map((rule) => {
        const applied = data.applied.find(({ id }) => id === rule.id);
        const history = data.history.find(({ id }) => id === rule.id);
        const value = rule.kind === "event" || rule.kind === "override" && rule.mode === "percent"
          ? `${rule.value}%` : `${healthQuantity(rule.value, unit)} per day`;
        return <li key={rule.id} className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm">
          <div className="min-w-0">
            <p className="font-medium">{rule.kind === "event" ? rule.name : labels[rule.kind]} · {value}</p>
            <p>{dateLabel(rule.start)} – {dateLabel(rule.end)}{rule.kind === "event" ? ` · ${scopeLabels[rule.scope]}${rule.annual ? " · Annual" : ""}` : ""}</p>
            <p className="break-words text-muted-foreground">{rule.reason}</p>
            <p className="text-xs text-muted-foreground">{applied?.changedDays ?? 0} days changed in this horizon · Saved {healthTimestamp(rule.createdAt, timezone)}</p>
            {history && <p className="mt-1 text-xs">Prior event {dateLabel(history.start)} – {dateLabel(history.end)} ·
              {" "}{healthQuantity(history.event.dailyUnits, unit)} per day vs {healthQuantity(history.baseline.dailyUnits, unit)} before the event ·
              {" "}{history.event.eligibleDays} reliable event days · {history.event.stockoutDays} stockout days ·
              {" "}{healthQuantity(history.closingOnHand, unit)} on hand at close</p>}
          </div>
          {editable && <Button size="sm" variant="outline" disabled={pending}
            aria-label={`Remove ${rule.kind === "event" ? rule.name : labels[rule.kind]}`} onClick={() => remove(rule.id)}>Remove</Button>}
        </li>;
      })}
    </ul>}
  </>;
}

const reasons: Record<string, string> = {
  route_disabled: "This transfer route is disabled.",
  unreconciled_inventory: "Stock and batch records need reconciliation.",
  insufficient_demand: "Destination demand is insufficient for a transfer estimate.",
  insufficient_source_demand: "The source has too little reliable demand history to protect its stock.",
  unreconciled_serials: "Source serials and batches need reconciliation.",
  no_safe_surplus: "There is no transferable surplus after holds, forecasts, expiry, and safety stock.",
};

function StockBalancing({ scope, unit, source }: { scope: PlanningScope; unit: string | null; source: number }) {
  const locations = useSessionStore((state) => state.locations);
  const permissions = useSessionStore((state) => state.permissions);
  const canComparePurchase = permissions.includes("*") || (permissions.includes("purchases.view") && permissions.includes("products.view_cost"));
  const sources = locations.filter(({ id, status }) => id !== scope.branch && status === "active");
  const balance = useMutation({ mutationFn: (input: BalanceInput) => checkStockBalance(scope, input) });
  const [selectionError, setSelectionError] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const sourceIds = form.getAll("source").map(Number);
    if (!sourceIds.length || sourceIds.length > 6) {
      balance.reset();
      setSelectionError(true);
      return;
    }
    setSelectionError(false);
    balance.mutate({ sourceIds, transitDays: Number(form.get("transit")), reviewDays: Number(form.get("review")),
      sourceSafetyUnits: Number(form.get("sourceSafety")), destinationSafetyUnits: Number(form.get("destSafety")),
      transferCost: Number(form.get("cost")), comparePurchase: form.has("comparePurchase") });
  }
  return <section className="space-y-3 border-t pt-4">
    <h3 className="font-semibold">Stock balancing</h3>
    {sources.length ? <form onSubmit={submit} onChange={() => {
      setSelectionError(false);
      if (!balance.isIdle) balance.reset();
    }} className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
      <fieldset className="space-y-1 sm:col-span-2 lg:col-span-3">
        <legend>Source locations (up to six)</legend>
        <div className="flex flex-wrap gap-3">{sources.map(({ id, name }) => <label key={id} className="flex items-center gap-1.5">
          <input type="checkbox" name="source" value={id} defaultChecked={sources.length === 1 || source === id} />{name}</label>)}</div>
      </fieldset>
      <label>Transit days<Input type="number" name="transit" required min={0} max={30} defaultValue={1} /></label>
      <label>Days of demand to cover<Input type="number" name="review" required min={1} max={60} defaultValue={Math.min(14, scope.horizon - 1)} /></label>
      <label>Safety stock at each source<Input type="number" name="sourceSafety" required min={0} step="0.001" defaultValue={0} /></label>
      <label>Destination safety stock<Input type="number" name="destSafety" required min={0} step="0.001" defaultValue={0} /></label>
      <label>Estimated cost per transfer<Input type="number" name="cost" required min={0} step="0.01" defaultValue={0} /></label>
      {canComparePurchase && <label className="flex items-center gap-2"><input type="checkbox" name="comparePurchase" /> Compare supplier purchases</label>}
      <Button type="submit" variant="outline" className="self-end" disabled={balance.isPending}>Simulate transfer options</Button>
    </form> : <p className="text-sm text-muted-foreground">You need access to another active location to check for surplus.</p>}
    {selectionError && <p role="alert" className="text-sm text-destructive">Select between one and six source locations.</p>}
    {balance.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(balance.error)}</p>}
    {balance.data && <>
      <p className="text-sm">{balance.data.destinationReason ? reasons[balance.data.destinationReason] :
        `Transfer need ${healthQuantity(balance.data.need, unit)} · Remaining need ${healthQuantity(balance.data.remaining, unit)} · Arrival ${dateLabel(balance.data.arrival)}`}</p>
      {balance.data.plannedIncoming > 0 && <p className="text-xs text-muted-foreground">Review {healthQuantity(balance.data.plannedIncoming, unit)} in draft or undated transfers before approving more stock.</p>}
      {balance.data.stockout && balance.data.stockout.date < balance.data.arrival &&
        <p className="text-sm">Projected stockout on {dateLabel(balance.data.stockout.date)} precedes the planned arrival.</p>}
      {balance.data.suggestedQuantity > 0 && <p className="text-sm">{healthQuantity(balance.data.destinationAvailable, unit)} available at destination today · {healthQuantity(balance.data.suggestedQuantity, unit)} proposed · Estimated transfer cost {healthMoney(balance.data.estimatedTransferSpend.toFixed(2), balance.data.currency)}</p>}
      {!!balance.data.purchaseAlternatives?.length && <div className="rounded-md border p-3 text-sm">
        <p className="font-medium">Purchases that can cover the same quantity by arrival</p>
        <ul>{balance.data.purchaseAlternatives.map((offer) => <li key={offer.supplierId}>
          {offer.supplierName} · {dateLabel(offer.estimatedArrival)} · {offer.estimatedTotal === null ? "Delivery cost unavailable" : healthMoney(offer.estimatedTotal.toFixed(2), balance.data.currency)}
        </li>)}</ul>
        {balance.data.estimatedPurchaseDifference !== null && <p>Estimated purchase cost minus transfer cost {healthMoney(balance.data.estimatedPurchaseDifference.toFixed(2), balance.data.currency)}</p>}
      </div>}
      <ul className="space-y-2">{balance.data.recommendations.map((row) => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
        <div><strong>{row.name}</strong><p>{row.quantity > 0 ? `${healthQuantity(row.quantity, unit)} suggested · ${healthQuantity(row.availableAfterDispatch, unit)} left available · ${healthMoney(row.costPerUnit?.toFixed(2) ?? null, balance.data.currency)} per unit`
          : row.reason ? reasons[row.reason] : `${healthQuantity(row.surplus, unit)} available if needed`}</p>
          {!!row.layers?.length && <details className="mt-2 text-xs">
            <summary className="cursor-pointer">Expected batch picks · verify at dispatch</summary>
            {row.layers.map((layer) => <p key={layer.batchId} className="mt-1">
              {layer.batchNumber} · {healthQuantity(layer.quantity, unit)} · {layer.until ? `Sell through ${dateLabel(layer.until)}` : "No expiry date"}
            </p>)}
          </details>}</div>
        {row.quantity > 0 && <Link className={buttonVariants({ variant: "outline", size: "sm" })}
          to={`/transfers?${new URLSearchParams({ fromLocationId: String(row.id), toLocationId: String(scope.branch),
            variantId: String(scope.variantId), quantity: String(row.quantity) })}`}>Review transfer draft</Link>}
      </li>)}</ul>
    </>}
  </section>;
}

export function AdvancedDemandPlanning({ scope, scopeKey, unit, timezone, initialOpen, source }: {
  scope: PlanningScope; scopeKey: string; unit: string | null; timezone: string; initialOpen: boolean; source: number;
}) {
  const [open, setOpen] = useState(initialOpen);
  const permissions = useSessionStore((state) => state.permissions);
  const canEdit = permissions.includes("*") || permissions.includes("inventory.forecasting.override");
  const canTransfer = permissions.includes("*") || permissions.includes("inventory.transfer");
  const client = useQueryClient();
  const data = useQuery({ queryKey: ["inventory-intelligence", scopeKey, "advanced", scope],
    queryFn: ({ signal }) => getForecastPlanning(scope, signal), enabled: open, retry: false });
  const refresh = () => client.invalidateQueries({ queryKey: ["inventory-intelligence", scopeKey] });
  const save = useMutation({ mutationFn: (input: AdjustmentInput) => saveForecastPlanning(scope, input), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: number) => removeForecastPlanning(scope, id), onSuccess: refresh });
  return <Card className="gap-3 p-4 shadow-none">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">Advanced demand planning</h2>
      <Button variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Close planning" : "Open planning"}</Button>
    </div>
    {open && <>
      {data.isPending && <p role="status" className="text-sm">Loading planning details…</p>}
      {data.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(data.error)} <Button variant="outline" size="sm" onClick={() => void data.refetch()}>Retry</Button></p>}
      {data.data && <>
        <AppliedAdjustments data={data.data} editable={canEdit} pending={save.isPending || remove.isPending} remove={remove.mutate} unit={unit} timezone={timezone} />
        {canEdit && <AdjustmentForm today={data.data.today} pending={save.isPending || remove.isPending} onSave={save.mutate} />}
        {(save.error || remove.error) && <p role="alert" className="text-sm text-destructive">{getErrorMessage(save.error ?? remove.error)}</p>}
      </>}
      {canTransfer && <StockBalancing scope={scope} unit={unit} source={source} />}
    </>}
  </Card>;
}
