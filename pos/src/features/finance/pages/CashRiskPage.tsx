import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ReportTable, type ReportColumn } from "@/features/reports/components/ReportTable";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { cashRiskHorizons, fetchCashRisk, saveCashRiskPolicy, type CashRisk, type CashRiskEvent, type CashRiskSettings } from "../finance.cashRisk.api";

const selectClass = "min-h-9 rounded-md border border-input bg-background px-2 text-sm";
const linkClass = "text-sm underline underline-offset-4";
const coverage = (value: string | null) => value === null ? null : `${value}%`;
const basisDescriptions = {
  unavailable: "A consolidated opening balance is needed to assess future cash risk.",
  recorded_cash: "Shortage estimates start from recorded cash. Projected reserve coverage requires verified available cash.",
  lower_of_recorded_and_available: "Shortages start from the lower of recorded and available cash. Reserve checks start from available cash. Both apply the daily forecast movements.",
};

function Metrics({ items }: { items: [string, string | number | null][] }) {
  return <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
    {items.map(([label, value]) => <div key={label}>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">{value ?? "—"}</dd>
    </div>)}
  </dl>;
}

function PolicyForm({ initial, currency, queryKey }: { initial: CashRisk["policy"]; currency: string; queryKey: readonly unknown[] }) {
  const [method, setMethod] = useState(initial.reserveMethod);
  const client = useQueryClient();
  const save = useMutation({ mutationFn: saveCashRiskPolicy, onSuccess: () => client.invalidateQueries({ queryKey }) });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    save.mutate({ reserveMethod: method, reserveAmount: method === "none" ? null : String(fields.get("amount")),
      reserveDays: method === "expense_days" ? Number(fields.get("days")) : null,
      horizon: fields.get("horizon") as CashRiskSettings["horizon"], alertsEnabled: fields.has("alerts"), cooldownHours: Number(fields.get("cooldown")) });
  }

  return <Card><CardHeader><CardTitle>Reserve and alert settings</CardTitle></CardHeader><CardContent>
    <form className="space-y-4" onSubmit={submit}>
      <fieldset disabled={save.isPending} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="grid content-start gap-1 text-sm">Reserve method
          <select className={selectClass} value={method} onChange={(event) => { setMethod(event.target.value as CashRiskSettings["reserveMethod"]); save.reset(); }}>
            <option value="none">No reserve target</option><option value="fixed">Fixed amount</option><option value="expense_days">Days of essential expenses</option>
          </select>
        </label>
        {method !== "none" && <label className="grid content-start gap-1 text-sm" key={method}>{method === "fixed" ? `Reserve amount (${currency})` : `Monthly essential expenses (${currency})`}
          <Input name="amount" inputMode="decimal" pattern="[0-9]{1,12}(\.[0-9]{1,2})?" required
            defaultValue={method === initial.reserveMethod && currency === initial.currency ? initial.reserveAmount ?? "" : ""} />
        </label>}
        {method === "expense_days" && <label className="grid content-start gap-1 text-sm">Days to cover
          <Input name="days" type="number" min={1} max={365} required defaultValue={initial.reserveDays ?? 30} />
          <span className="text-muted-foreground">The monthly budget is spread over 30 days.</span>
        </label>}
        <label className="grid content-start gap-1 text-sm">Risk horizon
          <select className={selectClass} name="horizon" defaultValue={initial.horizon}>
            {cashRiskHorizons.map((days) => <option key={days} value={days}>{days} days</option>)}
          </select>
        </label>
        <label className="grid content-start gap-1 text-sm">Alert repeat interval (hours)
          <Input name="cooldown" type="number" min={1} max={168} required defaultValue={initial.cooldownHours} />
        </label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="alerts" defaultChecked={initial.alertsEnabled} /> Notify business owners in-app</label>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save settings"}</Button>
        {save.isSuccess && <p role="status" className="text-sm">Settings saved.</p>}
        {save.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(save.error)}</p>}
      </div>
    </form>
  </CardContent></Card>;
}

export function CashRiskPage() {
  const businessId = useSessionStore((state) => state.businessId);
  return <CashRiskView key={businessId} businessId={businessId} />;
}

function CashRiskView({ businessId }: { businessId: number | null }) {
  const queryKey = ["finance", "cash-risk", businessId] as const;
  const query = useQuery({ queryKey, queryFn: fetchCashRisk });
  const data = query.data;
  const money = (value: string | null, currency = data?.currency) => value === null ? null : `${currency ?? ""} ${value}`;
  const columns: ReportColumn<CashRiskEvent>[] = [
    { key: "date", header: "Date", render: (row) => row.date },
    { key: "reference", header: "Source", render: (row) => <div>
      <Link className={linkClass} to={row.id.startsWith("posted:") || row.category === "cash_sales" ? "/finance/forecasts" : `/finance/calendar?date=${row.date}`}>{row.title}</Link>
      <p className="text-sm text-muted-foreground">{row.title === row.reference ? row.basis : `${row.reference} · ${row.basis}`}</p>
    </div> },
    { key: "confidence", header: "Classification", className: "capitalize", render: (row) => row.confidence },
    { key: "amount", header: "Amount", className: "tabular-nums", render: (row) => money(row.amount) },
  ];

  return <PageContainer>
    <PageHeader title="Cash Risk" description="Baseline cash shortages, funding gaps, and emergency reserve coverage."
      actions={<Button variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>Refresh</Button>} />
    {query.isPending && <p role="status">Assessing cash risk…</p>}
    {query.isError && <p role="alert" className="text-destructive">{getErrorMessage(query.error)}</p>}
    {data && <>
      <p className="text-sm text-muted-foreground">{data.asOf} to {data.to} · {data.confidence.level} confidence. {basisDescriptions[data.basis]} Future balances are end-of-day estimates.</p>
      {data.confidence.reasons.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        {data.confidence.reasons.map((reason) => <li key={reason}>{reason}</li>)}
      </ul>}
      <Card><CardHeader><CardTitle>Cash shortage</CardTitle></CardHeader><CardContent>
        <Metrics items={[
          ["First shortage", data.shortage.firstDate ?? (data.shortage.minimumBalance === null ? "Unavailable" : "None projected")],
          ["Lowest balance", money(data.shortage.minimumBalance)], ["Lowest balance date", data.shortage.minimumDate],
          ["Maximum funding gap to zero", money(data.shortage.maxFundingGap)], ["First recovery to zero or higher", data.shortage.firstRecoveryDate],
        ]} />
        {data.negativeAccounts.length > 0 && <div className="mt-4 space-y-1 text-sm">
          <Link className={linkClass} to="/finance/cash-position">Accounts with recorded negative balances</Link>
          <ul>{data.negativeAccounts.map((row) => <li key={row.id}>{row.name} · {money(row.balance, row.currency ?? undefined)}</li>)}</ul>
        </div>}
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Emergency reserve</CardTitle></CardHeader><CardContent>
        <Metrics items={[
          ["Reserve target", money(data.reserve.target)], ["Current available cash", money(data.currentAvailable)],
          ["Current coverage", coverage(data.reserve.currentCoveragePercent)], ["Current reserve shortfall", money(data.reserve.currentShortfall)],
          ["Current cash above reserve", money(data.reserve.cashAboveReserve)], ["First reserve breach", data.reserve.firstBreachDate],
          ["Forecast days below reserve", data.reserve.daysBelowReserve], ["Minimum reserve coverage", coverage(data.reserve.minimumCoveragePercent)],
          ["Maximum funding gap to reserve", money(data.reserve.maxFundingGap)],
        ]} />
        {data.reserve.cashAboveReserve !== null && <p className="mt-3 text-sm text-muted-foreground">Review upcoming obligations before committing cash above the reserve.</p>}
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Recommended actions</CardTitle></CardHeader><CardContent>
        {data.recommendations.length === 0 ? <p className="text-sm text-muted-foreground">No action flagged for this forecast window.</p> : <ul className="space-y-3">
          {data.recommendations.map((item) => <li key={item.code}>
            <Link className={linkClass} to={item.href}>{item.action}</Link><p className="text-sm text-muted-foreground">{item.reason}</p>
          </li>)}
        </ul>}
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Cash outflows on risk dates</CardTitle></CardHeader><CardContent>
        <ReportTable columns={columns} data={data.obligations} keyExtractor={(row) => row.id} emptyMessage="No projected outflows on risk dates." />
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Receipts expected by the first risk date</CardTitle></CardHeader><CardContent>
        <ReportTable columns={columns} data={data.expectedReceipts} keyExtractor={(row) => row.id} emptyMessage="No receipts listed before or on a first risk date." />
      </CardContent></Card>
      <PolicyForm initial={data.policy} currency={data.currency} queryKey={queryKey} />
    </>}
  </PageContainer>;
}
