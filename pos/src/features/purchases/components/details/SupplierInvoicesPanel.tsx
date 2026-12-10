import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency } from "@/lib/format";
import { useFinancialApproval } from "@/features/finance/components/useFinancialApproval";
import type { PurchaseDetailItem } from "../../purchase.types";

type Invoice = { id: number; invoiceNumber: string; invoiceDate: string; invoicedTotal: number; reviewedAt: string | null;
  dueDate: string | null; dueDateEvidence: string | null;
  voidedAt: string | null; match: { verifiedTotal: number; issues: { code: string; expected: number; actual: number; purchaseItemId?: number }[] } | null };
const matchLabels: Record<string, string> = {
  quantity_over_order: "Invoiced quantity exceeds the order",
  quantity_over_verified_receipt: "Invoiced quantity exceeds verified receipts",
  unit_price_difference: "Unit price differs", line_tax_difference: "Line tax differs",
  receipt_unit_price_difference: "Unit price differs from receipt cost",
  header_tax_difference: "Invoice tax differs", freight_difference: "Freight differs",
  invoice_arithmetic_difference: "Invoice declared total differs from its lines", purchase_value_difference: "Invoice total differs from order value",
};

export function SupplierInvoicesPanel({ purchaseId, items }: { purchaseId: number; items: PurchaseDetailItem[] }) {
  const path = `/purchases/${purchaseId}/supplier-invoices`;
  const businessId = useSessionStore((state) => state.businessId);
  const version = useSessionStore((state) => state.version);
  const [expanded, setExpanded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { hasPermission } = usePermissions();
  const queryClient = useQueryClient();
  const { requestApproval, approvalDialog } = useFinancialApproval();
  const invoices = useQuery({
    queryKey: ["supplier-invoices", businessId, version, purchaseId], enabled: expanded && businessId !== null,
    queryFn: async () => (await api.get<{ data: Invoice[] }>(path)).data.data,
  });

  async function refresh() {
    await Promise.all([
      invoices.refetch(),
      queryClient.invalidateQueries({ queryKey: ["supplier-finance"] }),
      queryClient.invalidateQueries({ queryKey: ["supplier-risk"] }),
    ]);
  }

  async function updateDueDate(event: FormEvent<HTMLFormElement>, invoice: Invoice) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      await api.put(`${path}/${invoice.id}/due-date`, {
        dueDate: String(values.get("dueDate") ?? "") || null,
        evidence: String(values.get("dueDateEvidence") ?? "").trim(),
      });
      await refresh();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally { setBusy(false); }
  }

  async function reviewInvoice(invoice: Invoice, action: "review" | "void", reason: string, approvalToken?: string) {
    setError("");
    setBusy(true);
    try {
      await api.post(`${path}/${invoice.id}/${action}`, { reason, approvalToken });
      await refresh();
    } catch (err) {
      if (!requestApproval(err, `${action} supplier invoice ${invoice.invoiceNumber}`, (token) => {
        void reviewInvoice(invoice, action, reason, token);
      })) setError(getErrorMessage(err));
    } finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const number = (key: string) => Number(values.get(key) || 0);
    const dueDate = String(values.get("dueDate") ?? "");
    setError("");
    setBusy(true);
    try {
      await api.post(path, {
        invoiceNumber: values.get("invoiceNumber"), invoiceDate: values.get("invoiceDate"),
        ...(dueDate ? { dueDate, dueDateEvidence: String(values.get("dueDateEvidence") ?? "").trim() } : {}),
        orderDiscount: number("orderDiscount"), orderTax: number("orderTax"), freight: number("freight"), invoicedTotal: number("invoicedTotal"),
        lines: items.flatMap((item) => {
          const quantity = number(`quantity-${item.id}`);
          return quantity > 0 ? [{ purchaseItemId: item.id, quantity, unitPrice: number(`unitPrice-${item.id}`),
            discount: number(`discount-${item.id}`), tax: number(`tax-${item.id}`) }] : [];
        }),
      });
      setAdding(false);
      await refresh();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally { setBusy(false); }
  }

  return <details className="rounded-lg border p-3" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold">Supplier invoices</summary>
    {approvalDialog}
    {expanded && <div className="mt-3 space-y-3">
      {invoices.isPending && <p role="status">Loading supplier invoices…</p>}
      {invoices.isError && <p role="alert">Unable to load supplier invoices.</p>}
      {invoices.data?.length === 0 && <p className="text-sm text-muted-foreground">No invoices recorded for this order.</p>}
      {invoices.data?.map((invoice) => <div key={invoice.id} className="space-y-2 rounded-md border p-3 text-sm">
        <p className="font-medium">{invoice.invoiceNumber} · {formatCurrency(invoice.invoicedTotal)}</p>
        <p>{invoice.invoiceDate} · {invoice.voidedAt ? "Voided" : invoice.reviewedAt ? "Reviewed" : "Awaiting review"}</p>
        {invoice.dueDate && <p>Contractual due date {invoice.dueDate}{invoice.dueDateEvidence && ` · ${invoice.dueDateEvidence}`}</p>}
        {!invoice.voidedAt && hasPermission("suppliers.edit") && hasPermission("suppliers.view_ledger") &&
          <details className="rounded border p-2">
            <summary className="cursor-pointer">Record or correct contractual due date</summary>
            <form key={invoice.dueDate} className="mt-2 space-y-2" onSubmit={(event) => void updateDueDate(event, invoice)}>
              <label>Due date<Input name="dueDate" type="date" min={invoice.invoiceDate} defaultValue={invoice.dueDate ?? ""} /></label>
              <label>Evidence or reason for removal<Input name="dueDateEvidence" required minLength={3} maxLength={500} /></label>
              <Button type="submit" size="sm" disabled={busy}>Save due date</Button>
            </form>
          </details>}
        {invoice.match && <p>Verified receipt value {formatCurrency(invoice.match.verifiedTotal)}</p>}
        {invoice.match?.issues.map((issue) => <p key={`${issue.code}:${issue.purchaseItemId ?? "header"}`} className="text-warning">
          {matchLabels[issue.code] ?? issue.code}
          {issue.purchaseItemId !== undefined && ` · ${items.find((item) => item.id === issue.purchaseItemId)?.productName ?? `Line #${issue.purchaseItemId}`}`}
          { ` · Expected ${issue.expected} · Invoiced ${issue.actual}` }
        </p>)}
        {!invoice.voidedAt && hasPermission("purchases.edit") && <form className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "void" ? "void" : "review";
            void reviewInvoice(invoice, action, String(values.get("reason") ?? "").trim());
          }}>
          <label className="min-w-40 flex-1">Review or void reason
            <Input required minLength={3} maxLength={500} name="reason" />
          </label>
          {!invoice.reviewedAt && <Button type="submit" size="sm" value="review" disabled={busy}>Complete review</Button>}
          <Button type="submit" size="sm" variant="outline" value="void" disabled={busy}>Void invoice</Button>
        </form>}
      </div>)}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {hasPermission("purchases.edit") && <Button size="sm" type="button" variant="outline" onClick={() => setAdding(!adding)}>
        {adding ? "Cancel entry" : "Record invoice"}
      </Button>}
      {adding && <form className="space-y-3 rounded-md border p-3 text-sm" onSubmit={(event) => { void submit(event); }}>
        <div className="grid grid-cols-2 gap-2">
          <label>Invoice number<Input required maxLength={120} name="invoiceNumber" /></label>
          <label>Invoice date<Input required type="date" name="invoiceDate" /></label>
          <label>Contractual due date<Input type="date" name="dueDate" /></label>
          <label>Due date evidence<Input maxLength={500} name="dueDateEvidence" placeholder="Required with a due date" /></label>
          <label>Declared total<Input required type="number" name="invoicedTotal" min="0" step="0.01" /></label>
          <label>Freight<Input type="number" name="freight" min="0" step="0.01" /></label>
          <label>Invoice discount<Input type="number" name="orderDiscount" min="0" step="0.01" /></label>
          <label>Invoice tax<Input type="number" name="orderTax" min="0" step="0.01" /></label>
        </div>
        {items.map((item) => <fieldset key={item.id} className="rounded border p-2">
          <legend>{item.productName}{item.variantName && ` · ${item.variantName}`}</legend>
          <div className="grid grid-cols-2 gap-2">
            <label>Quantity ({item.productUnit ?? "base units"})<Input type="number" name={`quantity-${item.id}`} min="0" step="0.001" /></label>
            <label>Price per base unit<Input type="number" name={`unitPrice-${item.id}`} min="0" step="0.000001" defaultValue={item.unitCost} /></label>
            <label>Line discount<Input type="number" name={`discount-${item.id}`} min="0" step="0.01" /></label>
            <label>Line tax<Input type="number" name={`tax-${item.id}`} min="0" step="0.01" /></label>
          </div>
        </fieldset>)}
        <Button type="submit" disabled={busy}>Save invoice</Button>
      </form>}
    </div>}
  </details>;
}
