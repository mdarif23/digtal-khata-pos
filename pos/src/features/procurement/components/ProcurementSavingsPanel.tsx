import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { intelligenceApi, type DateFilter, type SavingsCategory, type SavingsStatus } from "../api/procurementIntelligence.api";
import { panel, procurementMoney, table } from "./ProcurementOpportunityPanel";

const categories: Record<SavingsCategory, string> = {
  supplier_switch: "Supplier switch", negotiated_price: "Negotiated price", transportation: "Transportation",
  other_acquisition: "Other acquisition",
};
const stateLabels: Record<string, string> = {
  verified: "Realized", waiting_receipts: "Awaiting full receipt", landed_pending: "Awaiting landed-cost posting",
  landed_mismatch: "Landed-cost evidence requires review",
  adjusted_quantity: "Return or quantity adjustment", receipt_mismatch: "Receipt evidence requires review",
  missing_or_changed_order: "Order evidence missing or changed",
};

export function ProcurementSavingsPanel({ scope, dates, initialPurchaseId, canApprove }: {
  scope: string; dates: DateFilter; initialPurchaseId?: number; canApprove: boolean;
}) {
  const [purchaseId, setPurchaseId] = useState(initialPurchaseId ?? null);
  const [status, setStatus] = useState<SavingsStatus | "">("");
  const [page, setPage] = useState(1);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const queryClient = useQueryClient();
  const filters = { ...dates, page, ...(status ? { status } : {}) };
  const report = useQuery({ queryKey: ["procurement-intelligence", scope, "savings", filters], queryFn: () => intelligenceApi.savings(filters) });
  const options = useQuery({ queryKey: ["procurement-intelligence", scope, "baseline", purchaseId],
    enabled: canApprove && purchaseId !== null, queryFn: () => intelligenceApi.baselineOptions(purchaseId!) });
  const baseline = options.data;

  async function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!baseline?.eligible) return;
    const form = new FormData(event.currentTarget);
    const source = baseline.options.find(({ itemId }) => itemId === Number(form.get("source")));
    if (!source?.amount) return;
    setError(""); setMessage(""); setBusy(true);
    try {
      await intelligenceApi.approveBaseline({
        purchaseId: baseline.target.purchaseId, sourceItemId: source.itemId, approve: true,
        plannedAmount: baseline.target.plannedAmount, baselineAmount: source.amount,
        category: String(form.get("category")) as SavingsCategory, reason: String(form.get("reason")).trim(),
      });
      setMessage("Baseline approved. Realized savings will appear after the order costs reconcile.");
      await queryClient.invalidateQueries({ queryKey: ["procurement-intelligence", scope] });
    } catch (err) { setError(getErrorMessage(err)); }
    finally { setBusy(false); }
  }

  async function download() {
    setError("");
    try { await intelligenceApi.downloadSavings({ ...filters, page: 1 }); }
    catch (err) { setError(getErrorMessage(err)); }
  }

  return <>
    {canApprove && <section className={panel}>
      <h2 className="font-semibold">Approve a savings baseline</h2>
      <p className="text-sm text-muted-foreground">Use an unreceived, single-line supplier order in this branch. The historical order must match its variant, currency, and base quantity.</p>
      <form className="flex items-end gap-2" onSubmit={(event) => {
        event.preventDefault(); setError(""); setMessage("");
        setPurchaseId(Number(new FormData(event.currentTarget).get("purchaseId")));
      }}>
        <label className="grid gap-1 text-sm">Purchase order ID<Input name="purchaseId" type="number" min="1" max="2147483647"
          defaultValue={initialPurchaseId} required /></label>
        <Button type="submit" variant="outline" disabled={busy}>Load order</Button>
      </form>
      {options.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(options.error)}</p>}
      {purchaseId !== null && options.isPending && <p role="status" className="text-sm">Loading comparable orders…</p>}
      {baseline && <p className="text-sm"><strong>{baseline.target.orderNumber}</strong> · {baseline.target.variantName} · {baseline.target.quantity} base units · Planned {procurementMoney(baseline.target.plannedAmount, baseline.target.currency)}</p>}
      {baseline && !baseline.eligible && <p className="text-sm text-muted-foreground">{baseline.existingId ? "This order has an approved baseline." : "The order is no longer eligible for baseline approval."}</p>}
      {baseline?.eligible && baseline.options.filter((option) => Number(option.amount) > Number(baseline.target.plannedAmount)).length === 0 &&
        <p className="text-sm text-muted-foreground">No verified historical order at a higher comparable cost.</p>}
      {baseline?.eligible && baseline.options.some((option) => Number(option.amount) > Number(baseline.target.plannedAmount)) &&
        <form onSubmit={(event) => void approve(event)} key={baseline.target.itemId}>
          <fieldset className="space-y-3" disabled={busy}>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-sm">Historical order
                <select name="source" className="h-9 rounded-md border bg-background px-2" required defaultValue="">
                  <option value="" disabled>Select a comparable order</option>
                  {baseline.options.filter((option) => Number(option.amount) > Number(baseline.target.plannedAmount)).map((option) =>
                    <option key={option.itemId} value={option.itemId}>{option.orderNumber} · {option.supplierName} · {procurementMoney(option.amount, option.currency)} · {option.receivedOn}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-sm">Savings category
                <select name="category" defaultValue="negotiated_price" className="h-9 rounded-md border bg-background px-2">
                  {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </label>
            </div>
            <label className="grid gap-1 text-sm">Approval reason<Textarea name="reason" minLength={3} maxLength={400} required /></label>
            <Button type="submit">Approve baseline</Button>
          </fieldset>
        </form>}
      {message && <p role="status" className="text-sm">{message}</p>}
    </section>}
    <section className={panel}>
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div><h2 className="font-semibold">Procurement savings report</h2>
          <p className="text-sm text-muted-foreground">The date filter selects approvals. Receipt and landed-cost evidence reflect the current order state.</p></div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-sm">Status
            <select className="h-9 rounded-md border bg-background px-2" value={status} onChange={(event) => { setPage(1); setStatus(event.target.value as typeof status); }}>
              <option value="">All</option><option value="pending">Pending</option><option value="realized">Realized</option><option value="review">Requires review</option>
            </select>
          </label>
          <Button type="button" variant="outline" disabled={!report.data?.summary.total} onClick={() => void download()}>Export CSV</Button>
        </div>
      </header>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {report.isError && <p role="alert" className="text-sm text-destructive">{getErrorMessage(report.error)}</p>}
      {report.isPending && <p role="status" className="text-sm">Loading savings report…</p>}
      {report.data && <>
        <p className="text-sm">{report.data.period.from} to {report.data.period.to} · {report.data.summary.total} approved baselines · {report.data.summary.realizedLines} realized</p>
        <p className="text-sm">Approved estimate <strong>{procurementMoney(report.data.summary.approved, report.data.period.currency)}</strong>
          {" · "}Realized variance <strong>{procurementMoney(report.data.summary.realized, report.data.period.currency)}</strong></p>
        {report.data.summary.total > 500 && <p className="text-sm text-muted-foreground">CSV includes the latest 500 matching approvals.</p>}
        {report.data.rows.length === 0 ? <p className="text-sm text-muted-foreground">No approvals match this period and status.</p> :
          <div className="overflow-x-auto"><table className={table}>
            <thead><tr><th>Variant and suppliers</th><th>Baseline</th><th>Approved estimate</th><th>Actual cost</th><th>Realized variance</th><th>Status</th></tr></thead>
            <tbody>{report.data.rows.map((row) => <tr key={row.id}>
              <td>{row.evidence.variantName} · {row.quantity} base units
                <div className="text-xs text-muted-foreground">{row.evidence.sourceSupplierName} → {row.evidence.targetSupplierName}</div>
                <div className="space-x-2 text-xs"><Link className="text-primary underline" to={`/purchases-list?q=${encodeURIComponent(row.evidence.sourceOrder)}`}>{row.evidence.sourceOrder}</Link>
                  <Link className="text-primary underline" to={`/purchases-list?q=${encodeURIComponent(row.evidence.targetOrder)}`}>{row.evidence.targetOrder}</Link></div></td>
              <td>{procurementMoney(row.baseline, row.currency)}<div className="text-xs">Received {row.evidence.sourceReceivedOn}</div></td>
              <td>{procurementMoney(row.approvedSavings, row.currency)}<div className="text-xs">Planned {procurementMoney(row.planned, row.currency)}</div></td>
              <td>{row.actual === null ? "—" : procurementMoney(row.actual, row.currency)}</td>
              <td>{row.realized === null ? "—" : procurementMoney(row.realized, row.currency)}</td>
              <td>{stateLabels[row.state] ?? row.status}<div className="text-xs">{categories[row.category]} · {new Date(row.approvedAt).toLocaleDateString()}</div></td>
            </tr>)}</tbody>
          </table></div>}
        <div className="flex gap-2">
          {page > 1 && <Button variant="outline" size="sm" onClick={() => setPage(page - 1)}>Previous page</Button>}
          {page * report.data.limit < report.data.summary.total && <Button variant="outline" size="sm" onClick={() => setPage(page + 1)}>Next page</Button>}
        </div>
      </>}
    </section>
  </>;
}
