import { useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { getSuppliersApi } from "@/features/Contacts/contact.api";
import { useFinancialApproval } from "@/features/finance/components/useFinancialApproval";
import { createRequestUuid } from "@/lib/createRequestUuid";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import type { SupplierDueRow } from "../api/dueManagement.api";

type Advance = {
  id: number; supplierId: number; supplierName: string; amount: number; amountRemaining: number;
  method: string; externalReference: string | null; createdAt: string; reversed: boolean;
  allocations: { id: number; purchaseId: number; amount: number; reversalJournalId: number | null }[];
};
const base = "/finance/supplier-advances";
const selectClass = "w-full rounded-md border bg-background p-2";

export function SupplierAdvancesPanel({ payables }: { payables: SupplierDueRow[] }) {
  const [open, setOpen] = useState(false);
  const [selectedSupplier, setSelectedSupplier] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<{ signature: string; id: string } | null>(null);
  const businessId = useSessionStore((state) => state.businessId);
  const activeLocationId = useSessionStore((state) => state.activeLocationId);
  const { hasPermission } = usePermissions();
  const { requestApproval, approvalDialog } = useFinancialApproval();
  const queryClient = useQueryClient();
  const advances = useQuery({
    queryKey: ["supplier-advances", businessId, activeLocationId, selectedSupplier],
    enabled: open && hasPermission("suppliers.view_ledger"),
    queryFn: async () => (await api.get<{ data: Advance[] }>(base, {
      params: selectedSupplier ? { supplierId: Number(selectedSupplier) } : {},
    })).data.data,
  });
  const suppliers = useQuery({
    queryKey: ["supplier-advance-suppliers", businessId],
    enabled: open && hasPermission("suppliers.view"),
    queryFn: getSuppliersApi,
  });

  async function act(path: string, label: string, payload: Record<string, unknown>, approvalToken?: string): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      await api.post(path, { ...payload, approvalToken });
      request.current = null;
      await Promise.all([advances.refetch(), queryClient.invalidateQueries({ queryKey: ["due-management"] })]);
      return true;
    } catch (err) {
      if (!requestApproval(err, label, (token) => { void act(path, label, payload, token); })) {
        setError(getErrorMessage(err));
      }
      return false;
    } finally { setBusy(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>, path: string, label: string, payload: Record<string, unknown>, withKey = false) {
    event.preventDefault();
    const signature = JSON.stringify([path, payload, activeLocationId]);
    if (withKey && request.current?.signature !== signature) request.current = { signature, id: createRequestUuid() };
    void act(path, label, { ...payload, ...(withKey && { requestId: request.current?.id }) });
  }

  if (!hasPermission("suppliers.view_ledger")) return null;
  return <details className="rounded-lg border p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">Supplier advances</summary>
    {approvalDialog}
    {open && <div className="mt-3 space-y-4 text-sm">
      {suppliers.data && <label className="block max-w-sm">Filter by supplier
        <select className={selectClass} value={selectedSupplier} onChange={(event) => setSelectedSupplier(event.target.value)}>
          <option value="">All suppliers</option>
          {suppliers.data.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}
        </select>
      </label>}
      {hasPermission("suppliers.edit") && suppliers.data && <form className="grid gap-2 rounded-lg border p-3 md:grid-cols-3"
        onSubmit={(event) => {
          const data = new FormData(event.currentTarget);
          const externalReference = String(data.get("reference") ?? "").trim();
          submit(event, base, "supplier advance", { supplierId: Number(data.get("supplier")), amount: Number(data.get("amount")),
            method: data.get("method"), reason: data.get("reason"), ...(externalReference && { externalReference }) }, true);
        }}>
        <label>Supplier<select required name="supplier" className={selectClass} defaultValue="">
          <option value="" disabled>Select supplier</option>
          {suppliers.data.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}
        </select></label>
        <label>Advance amount<Input required name="amount" type="number" min="0.01" step="0.01" /></label>
        <label>Payment method<select name="method" className={selectClass} defaultValue="bank_transfer">
          <option value="bank_transfer">Bank transfer</option><option value="cash">Cash</option>
          <option value="cheque">Cheque</option><option value="card">Card</option><option value="other">Other</option>
        </select></label>
        <label>Payment reference<Input name="reference" maxLength={120} /></label>
        <label>Reason<Input required name="reason" minLength={3} maxLength={500} /></label>
        <Button type="submit" disabled={busy} className="self-end">Record advance</Button>
      </form>}
      {advances.isPending && <p role="status">Loading supplier advances…</p>}
      {advances.isError && <p role="alert">Unable to load supplier advances.</p>}
      {advances.data?.length === 0 && <p>No supplier advances for this view.</p>}
      {advances.data?.map((row) => {
        const purchaseOptions = payables.filter((purchase) => purchase.supplierId === row.supplierId && purchase.outstandingAmount > 0);
        const path = `${base}/${row.id}`;
        return <div key={row.id} className="space-y-2 rounded-lg border p-3">
          <p className="font-medium">{row.supplierName} · Advance #{row.id} · {formatCurrency(row.amount)}</p>
          <p>{row.reversed ? "Reversed" : `Unapplied ${formatCurrency(row.amountRemaining)}`} · {formatDateTime(row.createdAt)}{row.externalReference && ` · ${row.externalReference}`}</p>
          {row.amountRemaining > 0 && hasPermission("suppliers.edit") && purchaseOptions.length > 0 &&
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              const data = new FormData(event.currentTarget);
              submit(event, `${path}/allocations`, "allocate supplier advance",
                { purchaseId: Number(data.get("purchase")), amount: Number(data.get("amount")) }, true);
            }}>
              <label>Purchase order<select required name="purchase" className={selectClass} defaultValue="">
                <option value="" disabled>Select purchase</option>
                {purchaseOptions.map((purchase) => <option key={purchase.purchaseId} value={purchase.purchaseId}>{purchase.purchaseInvoice}</option>)}
              </select></label>
              <label>Amount to apply<Input required name="amount" type="number" min="0.01" max={row.amountRemaining} step="0.01" /></label>
              <Button type="submit" size="sm" disabled={busy}>Apply advance</Button>
            </form>}
          {row.allocations.map((allocation) => <div key={allocation.id} className="border-t pt-2">
            <p>Purchase #{allocation.purchaseId} · {formatCurrency(allocation.amount)} {allocation.reversalJournalId ? "reversed" : "applied"}</p>
            {!allocation.reversalJournalId && hasPermission("suppliers.approve_payment") && <form className="mt-2 flex flex-wrap items-end gap-2"
              onSubmit={(event) => submit(event, `${path}/allocations/${allocation.id}/reverse`, "reverse advance allocation",
                { reason: new FormData(event.currentTarget).get("reason") })}>
              <label>Reversal reason<Input required name="reason" minLength={3} maxLength={500} /></label>
              <Button type="submit" size="sm" variant="outline" disabled={busy}>Reverse allocation</Button>
            </form>}
          </div>)}
          {!row.reversed && row.amountRemaining === row.amount && hasPermission("suppliers.approve_payment") && <form className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => submit(event, `${path}/reverse`, "reverse recovered supplier advance",
              { reason: new FormData(event.currentTarget).get("reason") })}>
            <label>Recovery or correction reason<Input required name="reason" minLength={3} maxLength={500} /></label>
            <Button type="submit" size="sm" variant="outline" disabled={busy}>Reverse advance</Button>
          </form>}
        </div>;
      })}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>}
  </details>;
}
