import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getSupplierFinances, updateCreditLimit, type FinanceSummary } from "../api/supplierRisk.api";
import { formatProcurementAmount } from "../utils/priceMath";

const ageLabels = {
  due_today: "Due today", due_7: "Due in 1–7 days", due_30: "Due in 8–30 days", later: "Due later",
  late_30: "1–30 days overdue", late_60: "31–60 days overdue", late_90: "61–90 days overdue", late_older: "Over 90 days overdue",
  disputed: "Open dispute", multiple_invoices: "Multiple invoices without individual allocations",
  unreviewed: "Missing reviewed invoice", invoice_mismatch: "Invoice and obligation differ", no_due_date: "Missing contractual due date",
};

function Amounts({ values, currency }: { values: { label: string; amount: number | null }[]; currency: string | null }) {
  return <dl className="grid gap-2 sm:grid-cols-3">
    {values.map((row) => <div className="rounded border p-2" key={row.label}>
      <dt className="text-muted-foreground">{row.label}</dt>
      <dd className="font-medium tabular-nums">{formatProcurementAmount(row.amount, currency)}</dd>
    </div>)}
  </dl>;
}

function CreditPanel({ supplierId, credit, refresh }: { supplierId: number; credit: NonNullable<FinanceSummary["credit"]>; refresh: () => Promise<unknown> }) {
  const [edit, setEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const client = useQueryClient();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const raw = String(fields.get("limit") ?? "");
    setSaving(true);
    setError("");
    try {
      await updateCreditLimit(supplierId, raw === "" ? null : Number(raw), String(fields.get("reason") ?? "").trim());
      setEdit(false);
      await Promise.all([refresh(), client.invalidateQueries({ queryKey: ["supplier-risk"] })]);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally { setSaving(false); }
  }
  return <section className="space-y-2">
    <h4 className="font-semibold">Business-wide supplier credit</h4>
    <Amounts currency={credit.currency} values={[
      { label: "Received credit exposure", amount: credit.exposure }, { label: "Partially received balance to review", amount: credit.uncertain },
      { label: "Pending orders", amount: credit.pendingOrders }, { label: "Estimated available credit", amount: credit.available },
      { label: "Received exposure above limit", amount: credit.aboveLimit },
    ]} />
    <p>Recorded limit {formatProcurementAmount(credit.limit, credit.limitCurrency)} · Utilization {credit.utilization === null ? "Unavailable" : `${credit.utilization}%`}</p>
    <p className="text-muted-foreground">Utilization uses positive received balances. Unallocated advances remain separate. Partially received balances or {credit.otherCurrencyOrders} open orders in other or unknown currencies can prevent a reliable utilization figure.</p>
    {edit ? <form className="space-y-2" onSubmit={(event) => void submit(event)}>
      <label className="grid gap-1">Credit limit ({credit.currency})<Input name="limit" type="number" min={0} step="0.01"
        placeholder="Leave blank to remove" defaultValue={credit.limitCurrency === credit.currency ? credit.limit ?? "" : ""} /></label>
      <label className="grid gap-1">Reason<Input name="reason" required minLength={3} maxLength={500} /></label>
      <div className="flex gap-2"><Button type="submit" size="sm" disabled={saving}>{saving ? "Saving…" : "Save credit limit"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setEdit(false)}>Cancel</Button></div>
    </form> : <Button type="button" variant="outline" size="sm" onClick={() => { setEdit(true); setError(""); }}>Edit credit limit</Button>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </section>;
}

export function SupplierFinancePanel({ supplierId }: { supplierId: number }) {
  const scope = useSessionStore((state) => `${state.businessId}:${state.activeLocationId}`);
  const { hasPermission } = usePermissions();
  const [expanded, setExpanded] = useState(false);
  const result = useQuery({
    queryKey: ["supplier-finance", scope, supplierId], queryFn: () => getSupplierFinances(supplierId), enabled: expanded,
  });
  const data = result.data;
  return <details className="rounded-lg border bg-card p-4" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Supplier finances</summary>
    {expanded && <div className="mt-3 space-y-4 text-sm">
      {result.isPending && <p role="status">Loading supplier finances…</p>}
      {result.isError && <p role="alert" className="text-destructive">{getErrorMessage(result.error)}</p>}
      {data && <>
        <div className="flex flex-wrap gap-3">
          <Link className="text-primary underline" to="/due-management">Open Due Management</Link>
          {hasPermission("finance.view") && <Link className="text-primary underline" to="/finance/cash-flow">Open Cash Flow</Link>}
        </div>
        <h4 className="font-semibold">Operational supplier ledger at this location</h4>
        {data.balances.length === 0 && <p className="text-muted-foreground">No supplier ledger entries at this location.</p>}
        {data.balances.map((row) => <section key={row.currency ?? "legacy"} className="space-y-2">
          <h5 className="font-medium">{row.currency ?? "Legacy entries with unknown currency"}</h5>
          <Amounts currency={row.currency} values={[
            { label: "Gross purchase orders", amount: row.gross }, { label: "Net purchases", amount: row.net },
            { label: "Return credits", amount: row.returns }, { label: "Cancellations", amount: row.cancelled },
            { label: "Direct payments", amount: row.paid }, { label: "Advances applied, net", amount: row.appliedAdvance },
            { label: "Open payables", amount: row.outstanding }, { label: "Credit balances", amount: row.creditBalance },
            { label: "Net supplier ledger balance", amount: row.ledgerBalance },
            { label: "Pending order balances", amount: row.orderedOutstanding }, { label: "Disputed balances", amount: row.disputed },
          ]} />
        </section>)}
        {data.attributedGeneralLedger !== null && <p>Attributed general-ledger AP {formatProcurementAmount(data.attributedGeneralLedger, data.currency)}. The general ledger recognizes received goods, while the operational ledger includes purchase orders.</p>}
        {data.advances.map((row) => <p key={row.currency ?? "legacy"}>
          Advances paid {formatProcurementAmount(row.paid, row.currency)} · Unapplied {formatProcurementAmount(row.unapplied, row.currency)}{row.currency === null ? " · Unknown currency" : ""}
        </p>)}
        <section className="space-y-1">
          <h4 className="font-semibold">Payment timing and terms</h4>
          <p>{data.paymentTiming.averageDays === null ? "No eligible direct payments at this location." :
            `Average of ${data.paymentTiming.averageDays} days from order date across ${data.paymentTiming.count} direct payments.`}</p>
          <p>Recorded payment term {data.terms.paymentTermDays === null ? "unavailable" : `${data.terms.paymentTermDays} days`} ·
            Advance payment {data.terms.advancePaymentPercent === null ? "unavailable" : `${data.terms.advancePaymentPercent}%`}</p>
        </section>
        <section className="space-y-2">
          <h4 className="font-semibold">Payable aging and upcoming payments ({data.currency})</h4>
          <p className="text-muted-foreground">Aging requires one reviewed matching invoice, a contractual due date, and an attributable PO balance. The upcoming amounts show what is due in each interval.</p>
          {data.aging.length === 0 && <p>No open payables in {data.currency}.</p>}
          <Amounts currency={data.currency} values={Object.entries(ageLabels).flatMap(([key, label]) => {
            const row = data.aging.find((entry) => entry.bucket === key);
            return row ? [{ label: `${label} (${row.count})`, amount: row.amount }] : [];
          })} />
          {data.orders.length > 0 && <details className="rounded border p-2">
            <summary className="cursor-pointer">Open obligations ({data.orders.length} shown)</summary>
            <ul className="mt-2 space-y-1">{data.orders.map((order) => <li key={order.purchaseId}>
              {order.orderNumber}{order.invoiceNumber && ` · ${order.invoiceNumber}`} · {formatProcurementAmount(order.amount, data.currency)}
              {" · "}{order.dueDate ?? ageLabels[order.agingGap as keyof typeof ageLabels]}
            </li>)}</ul>
          </details>}
        </section>
        {data.credit && <CreditPanel key={scope} supplierId={supplierId} credit={data.credit} refresh={result.refetch} />}
      </>}
    </div>}
  </details>;
}
