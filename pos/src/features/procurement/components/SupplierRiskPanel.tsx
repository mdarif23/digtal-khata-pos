import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getSupplierRisk, runSupplierRiskCheck, updateRiskSettings, type RiskPeriod, type RiskSettings } from "../api/supplierRisk.api";
import { formatProcurementAmount } from "../utils/priceMath";

function RiskSettingsForm({ supplierId, data, refresh }: { supplierId: number; data: RiskSettings; refresh: () => Promise<unknown> }) {
  const save = useMutation({ mutationFn: (settings: RiskSettings) => updateRiskSettings(supplierId, settings), onSuccess: refresh });
  const check = useMutation({ mutationFn: () => runSupplierRiskCheck(supplierId) });
  return <details className="rounded border p-2">
    <summary className="cursor-pointer font-medium">Business risk settings</summary>
    <form className="mt-2 space-y-2" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      save.mutate({ enabled: fields.has("enabled"), concentrationPercent: Number(fields.get("concentration")), creditWarningPercent: Number(fields.get("credit")) });
    }}>
      <label className="flex gap-2"><input name="enabled" type="checkbox" defaultChecked={data.enabled} /> Daily in-app risk checks</label>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1">Spend concentration threshold (%)<Input name="concentration" type="number" min={1} max={100} required defaultValue={data.concentrationPercent} /></label>
        <label className="grid gap-1">Credit utilization warning (%)<Input name="credit" type="number" min={1} max={100} required defaultValue={data.creditWarningPercent} /></label>
      </div>
      <Button type="submit" size="sm" disabled={save.isPending}>Save risk settings</Button>
      {save.isError && <p role="alert" className="text-destructive">{getErrorMessage(save.error)}</p>}
      {save.isSuccess && <p role="status">Risk settings saved.</p>}
    </form>
    <div className="mt-3 space-y-1 border-t pt-2">
      <Button size="sm" variant="outline" type="button" disabled={check.isPending} onClick={() => check.mutate()}>Check current risks now</Button>
      <p className="text-muted-foreground">The check uses the last 90 days and records each active rule at most once per week for this supplier and scope.</p>
      {check.isSuccess && <p role="status">{check.data.created} new in-app alerts.</p>}
      {check.isError && <p role="alert" className="text-destructive">{getErrorMessage(check.error)}</p>}
    </div>
  </details>;
}

export function SupplierRiskPanel({ supplierId, canManage }: { supplierId: number; canManage: boolean }) {
  const scope = useSessionStore((state) => `${state.businessId}:${state.activeLocationId}`);
  const [expanded, setExpanded] = useState(false);
  const [period, setPeriod] = useState<RiskPeriod>({});
  const risk = useQuery({
    queryKey: ["supplier-risk", scope, supplierId, period], queryFn: () => getSupplierRisk(supplierId, period), enabled: expanded,
  });
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPeriod({ from: String(fields.get("from") ?? "") || undefined, to: String(fields.get("to") ?? "") || undefined });
  }
  const data = risk.data;
  const metric = (value: number, unit: "percent" | "currency" | "orders" | "issues" | "variants") => {
    if (unit === "currency") return formatProcurementAmount(value, data?.currency);
    return `${value}${unit === "percent" ? "%" : ` ${unit}`}`;
  };
  return <details className="rounded-lg border bg-card p-4" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Supplier dependency and risk</summary>
    {expanded && <div className="mt-3 space-y-4 text-sm">
      <form onSubmit={apply} className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">Period start<Input key={data?.period.from ?? "from"} name="from" type="date" defaultValue={data?.period.from ?? period.from} /></label>
        <label className="grid gap-1">Period end<Input key={data?.period.to ?? "to"} name="to" type="date" max={data?.period.today} defaultValue={data?.period.to ?? period.to} /></label>
        <Button type="submit" size="sm" variant="outline">Apply period</Button>
      </form>
      {risk.isPending && <p role="status">Loading supplier risks…</p>}
      {risk.isError && <p role="alert" className="text-destructive">{getErrorMessage(risk.error)}</p>}
      {data && <>
        <section className="space-y-2">
          <h4 className="font-semibold">Spend concentration at this location</h4>
          <p><strong>{data.dependency.spend.share === null ? "Unavailable" : `${data.dependency.spend.share}%`}</strong>
            {" · "}{formatProcurementAmount(data.dependency.spend.supplierSpend, data.currency)} of {formatProcurementAmount(data.dependency.spend.totalSpend, data.currency)}
            {" · "}{data.dependency.spend.supplierOrders} of {data.dependency.spend.sampleOrders} eligible orders</p>
          <p className="text-muted-foreground">
            Largest supplier {data.dependency.spend.topShare === null ? "—" : `${data.dependency.spend.topShare}%`} · Top three {data.dependency.spend.topThreeShare === null ? "—" : `${data.dependency.spend.topThreeShare}%`}.
            {" "}Spend uses completed received POs in the period after finalized returns and cancellations.
            {data.dependency.spend.excludedCurrencyOrders > 0 && ` ${data.dependency.spend.excludedCurrencyOrders} orders use other or unknown currencies.`}
          </p>
        </section>
        <section className="space-y-2">
          <h4 className="font-semibold">Variant sourcing</h4>
          <p>{data.dependency.trackedVariants} variants · {data.dependency.soleSourceVariants} with this supplier as the only catalog source · {data.dependency.unverifiedBackupVariants} without a validated backup.</p>
          <p className="text-muted-foreground">A validated backup has confirmed location coverage, recorded availability in the last 30 days, and a current comparable quote.</p>
          {data.dependency.variants.length > 0 && <details className="rounded border p-2">
            <summary className="cursor-pointer font-medium">Variant evidence ({data.dependency.variants.length} shown)</summary>
            <ul className="mt-2 space-y-2">{data.dependency.variants.map((row) => <li key={row.variantId} className="border-b pb-2">
              <p className="font-medium">{row.name} · {row.sku} {row.critical && <Badge variant="secondary">Reorder tracked</Badge>}</p>
              <p>{row.activeSources} catalog sources · {row.verifiedBackups} validated backups{row.leadTimeDays !== null && ` · ${row.leadTimeDays} days configured lead time`}</p>
              {row.backups.length > 0 && <p className="text-muted-foreground">{row.backups.map((backup) =>
                <span className="mr-3 inline-block" key={backup.supplierId}><Link className="text-primary underline" to={`/procurement/suppliers/${backup.supplierId}`}>{backup.name}</Link>
                  {" · "}{backup.verified ? "Validated" : "Needs verification"}</span>)}</p>}
            </li>)}</ul>
          </details>}
        </section>
        <section className="space-y-2">
          <h4 className="font-semibold">Risk indicators</h4>
          {data.risks.length === 0 && <p className="text-muted-foreground">No rules triggered for the available evidence.</p>}
          {data.risks.map((item) => <article key={item.code} className="space-y-1 rounded border p-2">
            <p className="font-medium">{item.title} <Badge variant="secondary">{item.severity}</Badge></p>
            <p>Observed {metric(item.value, item.unit)} · Threshold {metric(item.threshold, item.unit)} · {item.confidence} evidence</p>
            <p className="text-muted-foreground">{item.basis} {item.action}</p>
            {item.evidenceIds.length > 0 && <p className="text-muted-foreground">Supporting {item.unit === "orders" ? "purchase" : "variant"} IDs {item.evidenceIds.join(", ")}</p>}
          </article>)}
        </section>
        {canManage && <RiskSettingsForm key={scope} supplierId={supplierId} data={data.policy} refresh={risk.refetch} />}
      </>}
    </div>}
  </details>;
}
