import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { intelligenceApi, type BasketInput, type DateFilter } from "../api/procurementIntelligence.api";
import { quotationApi } from "../api/supplierQuotation.api";
import { ProcurementOpportunityPanel, panel, procurementMoney, procurementRate, table } from "../components/ProcurementOpportunityPanel";
import { ProcurementSavingsPanel } from "../components/ProcurementSavingsPanel";

const pagePath = "/suppliers/intelligence";
const tabs = { dashboard: "Overview", opportunities: "Opportunities", savings: "Savings report", negotiation: "Negotiation" };

function id(value: string | null) {
  return value && /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 2147483647 ? Number(value) : undefined;
}

function linkedBasket(params: URLSearchParams): BasketInput | undefined {
  const current = id(params.get("current"));
  const raw = params.get("basket")?.split(",") ?? [];
  if (!current || raw.length === 0 || raw.length > 4) return undefined;
  const lines = raw.flatMap((value) => {
    const [variant, quantity] = value.split(":");
    const variantId = id(variant ?? null);
    return variantId && quantity && /^\d{1,8}(\.\d{1,3})?$/.test(quantity) && Number(quantity) > 0
      ? [{ variantId, quantity: Number(quantity) }] : [];
  });
  if (lines.length !== raw.length || new Set(lines.map(({ variantId }) => variantId)).size !== lines.length) return undefined;
  const deadline = params.get("requiredBy");
  return { currentSupplierId: current, requiredBy: deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? deadline : null, lines };
}

function QueryMessage({ isPending, error }: { isPending: boolean; error: unknown }) {
  if (error) return <p role="alert" className="text-sm text-destructive">{getErrorMessage(error)}</p>;
  if (isPending) return <p role="status" className="text-sm text-muted-foreground">Loading procurement intelligence…</p>;
  return null;
}

function Metric({ label, value, detail }: { label: string; value: string | number; detail?: string }) {
  return <div className="space-y-1 rounded-lg border bg-card p-3">
    <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
    <dd className="text-xl font-semibold tabular-nums">{value}</dd>
    {detail && <dd className="text-xs text-muted-foreground">{detail}</dd>}
  </div>;
}

function DashboardPanel({ scope, dates }: { scope: string; dates: DateFilter }) {
  const dashboard = useQuery({ queryKey: ["procurement-intelligence", scope, "dashboard", dates], queryFn: () => intelligenceApi.dashboard(dates) });
  const savings = useQuery({ queryKey: ["procurement-intelligence", scope, "savings", { ...dates, page: 1 }],
    queryFn: () => intelligenceApi.savings({ ...dates, page: 1 }) });
  const data = dashboard.data;
  if (!data) return <QueryMessage isPending={dashboard.isPending} error={dashboard.error} />;
  const { period, spend, branch, payables, delivery } = data;
  const money = (amount: string | number | null | undefined) => procurementMoney(amount, period.currency);
  return <>
    <p className="text-sm text-muted-foreground">{period.from} to {period.to} · {period.currency}
      {spend.excludedCurrencyOrders > 0 && ` · ${spend.excludedCurrencyOrders} orders in other or unrecorded currencies excluded`}</p>
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
      <Metric label="Active suppliers" value={branch.activeSuppliers} detail={`${branch.preferredSuppliers} preferred`} />
      <Metric label="Net purchases" value={money(spend.netPurchases)} detail={`${spend.orders} orders · closed-order ledger activity`} />
      <Metric label="On-time delivery" value={procurementRate(delivery.onTimeRate)} detail={`${delivery.eligibleCompleted} measured orders${delivery.sampleLimited ? " · latest 300 reviewed" : ""}`} />
      <Metric label="On time and in full" value={procurementRate(delivery.otifRate)} detail={`${delivery.overdueOpen} open past promise in sample`} />
      <Metric label="Verified supplier defect rate" value={procurementRate(branch.defectRate)} detail={`${branch.inspectedReceipts} of ${branch.trackedReceipts} receipts inspected`} />
      <Metric label="Suppliers with recent risk alerts" value={branch.highRiskSuppliers} detail="Last 30 days" />
      {branch.openIssues !== null && <Metric label="Open supplier issues" value={branch.openIssues} />}
      {savings.data && <>
        <Metric label="Approved savings estimates" value={money(savings.data.summary.approved)} detail={`${savings.data.summary.total} approved baselines`} />
        <Metric label="Realized savings variance" value={money(savings.data.summary.realized)} detail={`${savings.data.summary.realizedLines} verified orders`} />
      </>}
      {payables && <>
        <Metric label="Received orders outstanding" value={money(payables.outstanding)} />
        <Metric label="Confirmed overdue payable" value={money(payables.overdue)} detail="Verified invoice due dates" />
      </>}
    </dl>
    {savings.isError && <QueryMessage isPending={false} error={savings.error} />}
    <div className="grid gap-4 lg:grid-cols-2">
      <section className={panel}>
        <h2 className="font-semibold">Monthly net purchases</h2>
        {spend.monthly.length ? <div className="h-60 min-w-0" role="img" aria-label="Monthly supplier net purchases">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={spend.monthly.map(({ month, amount }) => ({ month, amount: Number(amount) }))}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="month" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} width={60} /><Tooltip formatter={(value) => money(Number(value))} />
              <Bar dataKey="amount" name="Net purchases" fill="var(--color-chart-1)" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div> : <p className="text-sm text-muted-foreground">No closed-order purchasing activity in this period.</p>}
        {spend.monthly.length > 0 && <details className="text-xs text-muted-foreground"><summary>Monthly values</summary>
          {spend.monthly.map(({ month, amount }) => <p key={month}>{month} · {money(amount)}</p>)}</details>}
      </section>
      <section className={panel}>
        <h2 className="font-semibold">Priority actions</h2>
        <div className="grid gap-2 text-sm">
          <Link className="text-primary underline" to={`${pagePath}?view=opportunities`}>Compare suppliers and consolidation</Link>
          <Link className="text-primary underline" to="/procurement/prices">Review price changes</Link>
          <Link className="text-primary underline" to={`${pagePath}?view=savings`}>Review approved savings and actuals</Link>
          {branch.expiring.map((row) => <Link className="text-primary underline" key={`${row.requestId}:${row.supplierId}`}
            to={`/procurement/quotation-requests/${row.requestId}`}>{row.name} · Quote valid through {row.validThrough}</Link>)}
          {delivery.overdue.map((row) => <Link className="text-primary underline" key={row.purchaseId}
            to={`/purchases-list?q=${encodeURIComponent(row.purchaseOrderNumber)}`}>Follow up {row.purchaseOrderNumber} · Promise {row.promisedDate}</Link>)}
        </div>
      </section>
    </div>
    <section className={panel}>
      <h2 className="font-semibold">Purchases by supplier</h2>
      {!spend.suppliers.length ? <p className="text-sm text-muted-foreground">No supplier purchasing activity in this period.</p> :
        <div className="overflow-x-auto"><table className={table}>
          <thead><tr><th>Supplier</th><th>Net purchases</th><th>Orders</th><th>Spend share</th><th>Evidence</th></tr></thead>
          <tbody>{spend.suppliers.map((row) => <tr key={row.id}>
            <td><Link className="text-primary underline" to={`/procurement/suppliers/${row.id}`}>{row.name}</Link></td>
            <td>{money(row.amount)}</td><td>{row.orders}</td><td>{procurementRate(row.share)}</td>
            <td><Link className="text-primary underline" to={`${pagePath}?view=negotiation&supplierId=${row.id}`}>Negotiation report</Link></td>
          </tr>)}</tbody>
        </table></div>}
    </section>
    {payables && <section className={panel}>
      <h2 className="font-semibold">Accounts payable aging</h2>
      <p className="text-sm text-muted-foreground">Current balances on received and partially received orders. Open-order commitments {money(payables.ordered)}.</p>
      <div className="overflow-x-auto"><table className={table}><thead><tr><th>Bucket</th><th>Amount</th><th>Orders</th></tr></thead>
        <tbody>{payables.buckets.map((row) => <tr key={row.bucket}><td>{row.bucket}</td><td>{money(row.amount)}</td><td>{row.orders}</td></tr>)}</tbody></table></div>
    </section>}
    {branch.issueMonths && branch.issueMonths.length > 0 && <section className={panel}>
      <h2 className="font-semibold">Supplier issue resolution</h2>
      <div className="overflow-x-auto"><table className={table}>
        <thead><tr><th>Month</th><th>Opened</th><th>Closed</th></tr></thead>
        <tbody>{branch.issueMonths.map((row) => <tr key={row.month}><td>{row.month}</td><td>{row.opened}</td><td>{row.closed}</td></tr>)}</tbody>
      </table></div>
    </section>}
    {branch.scores.length > 0 && <section className={panel}>
      <h2 className="font-semibold">Latest saved supplier scorecards</h2>
      <div className="overflow-x-auto"><table className={table}>
        <thead><tr><th>Supplier</th><th>Score</th><th>Confidence</th><th>Period</th><th>Saved</th></tr></thead>
        <tbody>{branch.scores.map((row) => <tr key={row.supplierId}>
          <td><Link className="text-primary underline" to={`/procurement/suppliers/${row.supplierId}`}>{row.name}</Link></td>
          <td>{row.score ?? "Unavailable"}</td><td>{row.confidence}</td><td>{row.from} to {row.to}</td><td>{row.capturedOn}</td>
        </tr>)}</tbody>
      </table></div>
    </section>}
  </>;
}

function NegotiationPanel({ scope, dates, supplierId, chooseSupplier }: {
  scope: string; dates: DateFilter; supplierId?: number; chooseSupplier: (id: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [percent, setPercent] = useState(2);
  const suppliers = useQuery({ queryKey: ["procurement-intelligence", scope, "suppliers", search.trim()], enabled: search.trim().length >= 2,
    queryFn: () => quotationApi.suppliers(search.trim()) });
  const report = useQuery({ queryKey: ["procurement-intelligence", scope, "negotiation", supplierId, dates, percent], enabled: supplierId !== undefined,
    queryFn: () => intelligenceApi.negotiation(supplierId!, { ...dates, percent }) });
  const data = report.data;
  return <>
    <section className={panel}>
      <h2 className="font-semibold">Negotiation evidence</h2>
      <label className="grid max-w-sm gap-1 text-sm">Find supplier<Input value={search} maxLength={100} onChange={(event) => setSearch(event.target.value)} /></label>
      {suppliers.isError && <QueryMessage isPending={false} error={suppliers.error} />}
      {suppliers.data?.map((row) => <Button key={row.id} variant="outline" type="button" size="sm" className="mr-1 mb-1"
        onClick={() => { chooseSupplier(row.id); setSearch(""); }}>{row.name}</Button>)}
      {supplierId && <QueryMessage isPending={report.isPending} error={report.error} />}
      {data && <>
        <h3 className="font-medium"><Link className="text-primary underline" to={`/procurement/suppliers/${data.supplierId}`}>{data.supplierName}</Link></h3>
        <p className="text-sm">{data.period.from} to {data.period.to}</p>
        <dl className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Metric label="Net purchases" value={procurementMoney(data.spend.netPurchases, data.period.currency)} detail={`${data.spend.orders} closed orders`} />
          <Metric label="On-time delivery" value={procurementRate(data.delivery.onTimeRate)} detail={`${data.delivery.eligibleCompleted} measured orders`} />
          <Metric label="On time and in full" value={procurementRate(data.delivery.otifRate)} />
          <Metric label="Mean verified variant defect rate" value={procurementRate(data.quality.meanVariantDefectRate)} detail={`${data.quality.reviewedReceipts} of ${data.quality.receipts} receipts inspected`} />
        </dl>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault(); setPercent(Number(new FormData(event.currentTarget).get("percent")));
        }}>
          <label className="grid gap-1 text-sm">Scenario price reduction (%)<Input name="percent" type="number" min={0} max={100} step="0.01" defaultValue={percent} required /></label>
          <Button type="submit" variant="outline">Calculate scenario</Button>
        </form>
        <p className="text-sm">A {data.scenario.reductionPercent}% reduction on the same net spend would save an estimated <strong>{procurementMoney(data.scenario.savings, data.period.currency)}</strong>.</p>
        {data.spend.orders > 1 && <p className="text-sm">Use repeat purchasing volume to request a tier or freight quote. <Link className="text-primary underline" to="/procurement/quotation-requests">Open supplier quotations</Link></p>}
        {data.delivery.eligibleCompleted >= 3 && (data.delivery.onTimeRate ?? 100) < 95 &&
          <p className="text-sm">Review delivery commitments using the recorded late-order history.</p>}
        {Boolean(data.quality.meanVariantDefectRate) && <p className="text-sm">Review replacement terms against verified supplier defects.</p>}
        {data.finance?.balances.filter(({ currency }) => currency === data.period.currency).map((row) =>
          <p className="text-sm" key={row.currency}>Payments {procurementMoney(row.paid, data.period.currency)} · Outstanding {procurementMoney(row.outstanding, data.period.currency)} · Net credit balance {procurementMoney(row.creditBalance, data.period.currency)}</p>)}
      </>}
    </section>
    {data && data.scores.length > 0 && <section className={panel}>
      <h2 className="font-semibold">Saved performance trend</h2>
      <p className="text-sm text-muted-foreground">Each point reflects the evidence and scoring policy saved on that date.</p>
      <div className="overflow-x-auto"><table className={table}>
        <thead><tr><th>Saved date</th><th>Score</th><th>On-time delivery</th><th>Mean verified variant defect rate</th></tr></thead>
        <tbody>{data.scores.map((point) => <tr key={point.day}><td>{point.day}</td><td>{point.score ?? "Unavailable"}</td>
          <td>{procurementRate(point.delivery)}</td><td>{procurementRate(point.quality)}</td></tr>)}</tbody>
      </table></div>
    </section>}
    {data && <section className={panel}>
      <h2 className="font-semibold">Product-level purchasing evidence</h2>
      <p className="text-sm text-muted-foreground">Average receipt price is weighted by accepted base quantity. Returns are counted on their return dates.</p>
      <p className="text-sm text-muted-foreground">Shelf life uses dated accepted units linked to matching receipts. Short-dated means 0–30 days left at receipt.
        Rejections include all reasons. These figures do not change supplier scores.</p>
      {data.variants.length === 0 ? <p className="text-sm">No receipts in the selected currency and period.</p> :
        <div className="overflow-x-auto"><table className={table}>
          <thead><tr><th>Variant</th><th>Accepted units</th><th>Returned units</th><th>Average receipt price</th>
            <th>Rejected units</th><th>Dated units</th><th>Average days left</th><th>Short-dated share</th><th>Expired share</th></tr></thead>
          <tbody>{data.variants.map((row) => <tr key={row.variantId}>
            <td><Link className="text-primary underline" to={`/procurement/prices/${row.variantId}`}>{row.name} ({row.sku})</Link></td>
            <td>{row.quantity}</td><td>{row.returns}</td><td>{row.unitPrice === null ? "—" : procurementMoney(row.unitPrice, data.period.currency)}</td>
            <td>{row.rejected}</td><td>{row.dated}</td><td>{row.shelfDays ?? "—"}</td>
            <td>{procurementRate(row.dated ? 100 * row.shortDated / row.dated : null)}</td>
            <td>{procurementRate(row.dated ? 100 * row.expiredOnArrival / row.dated : null)}</td>
          </tr>)}</tbody>
        </table></div>}
    </section>}
  </>;
}

function IntelligenceWorkspace({ scope, locationName, canApprove }: { scope: string; locationName: string; canApprove: boolean }) {
  const [params, setParams] = useSearchParams();
  const [dates, setDates] = useState<DateFilter>({});
  const rawView = params.get("view");
  const view = rawView && Object.hasOwn(tabs, rawView) ? rawView as keyof typeof tabs : "dashboard";
  const initialPurchaseId = id(params.get("purchaseId"));
  const supplierId = id(params.get("supplierId"));
  const initialBasket = linkedBasket(params);

  function applyDates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const from = String(form.get("from") ?? ""), to = String(form.get("to") ?? "");
    setDates({ ...(from ? { from } : {}), ...(to ? { to } : {}) });
  }

  return <main className="mx-auto max-w-7xl space-y-4 p-4 sm:p-6">
    <header><h1 className="text-2xl font-semibold">Supplier Intelligence</h1>
      <p className="text-sm text-muted-foreground">{locationName}</p></header>
    <nav className="flex flex-wrap gap-1 border-b pb-2" aria-label="Supplier intelligence views">
      {(Object.entries(tabs) as [keyof typeof tabs, string][]).map(([key, label]) => <Link key={key}
        className={`rounded-md px-3 py-2 text-sm ${view === key ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted"}`}
        aria-current={view === key ? "page" : undefined} to={`${pagePath}?view=${key}`}>{label}</Link>)}
    </nav>
    {view !== "opportunities" && <form onSubmit={applyDates} className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm">From<Input type="date" name="from" /></label>
      <label className="grid gap-1 text-sm">Through<Input type="date" name="to" /></label>
      <Button type="submit" variant="outline">Apply dates</Button>
    </form>}
    {view === "dashboard" && <DashboardPanel scope={scope} dates={dates} />}
    {view === "opportunities" && <ProcurementOpportunityPanel key={params.toString()} scope={scope} canNotify={canApprove}
      {...(initialBasket ? { initialBasket } : {})} />}
    {view === "savings" && <ProcurementSavingsPanel key={`${initialPurchaseId}:${dates.from}:${dates.to}`}
      scope={scope} dates={dates} canApprove={canApprove} {...(initialPurchaseId === undefined ? {} : { initialPurchaseId })} />}
    {view === "negotiation" && <NegotiationPanel scope={scope} dates={dates} {...(supplierId === undefined ? {} : { supplierId })}
      chooseSupplier={(selected) => setParams({ view: "negotiation", supplierId: String(selected) })} />}
  </main>;
}

export function SupplierIntelligencePage() {
  const { businessId, activeLocationId, activeLocationName, permissions } = useSessionStore();
  if (!activeLocationId) return <p className="p-6">Select an active location to review supplier intelligence.</p>;
  const scope = `${businessId}:${activeLocationId}`;
  return <IntelligenceWorkspace key={scope} scope={scope} locationName={activeLocationName ?? "Active location"}
    canApprove={permissions.includes("*") || permissions.includes("purchases.edit")} />;
}
