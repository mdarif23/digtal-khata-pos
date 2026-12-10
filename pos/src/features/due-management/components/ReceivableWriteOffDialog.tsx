import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { useFinancialApproval } from "@/features/finance/components/useFinancialApproval";
import { createRequestUuid } from "@/lib/createRequestUuid";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import type { CustomerDueRow } from "../api/dueManagement.api";

type WriteOff = { id: number; amount: number; reason: string; createdAt: string; journalId: number; reversalJournalId: number | null };

export function ReceivableWriteOffDialog({ invoice, close }: { invoice: CustomerDueRow; close: () => void }) {
  const businessId = useSessionStore((state) => state.businessId);
  const { hasPermission } = usePermissions();
  const { requestApproval, approvalDialog } = useFinancialApproval();
  const client = useQueryClient();
  const path = `/due-management/sales/${invoice.saleId}/write-offs`;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<{ signature: string; id: string } | null>(null);
  const entries = useQuery({
    queryKey: ["receivable-write-offs", businessId, invoice.saleId],
    queryFn: async () => (await api.get<{ data: WriteOff[] }>(path)).data.data,
  });

  async function act(endpoint: string, label: string, payload: Record<string, unknown>, approvalToken?: string) {
    setBusy(true);
    setError("");
    try {
      await api.post(endpoint, { ...payload, approvalToken });
      request.current = null;
      await Promise.all([entries.refetch(), client.invalidateQueries({ queryKey: ["due-management"] })]);
    } catch (err) {
      if (!requestApproval(err, label, (token) => { void act(endpoint, label, payload, token); })) {
        setError(getErrorMessage(err));
      }
    } finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    {approvalDialog}
    <DialogContent className="max-h-[80vh] overflow-auto">
      <DialogHeader>
        <DialogTitle>Receivable write-offs</DialogTitle>
        <DialogDescription>Invoice {invoice.invoiceNumber} · {invoice.customerName ?? "Customer"}</DialogDescription>
      </DialogHeader>
      {entries.isPending && <p role="status">Loading write-offs…</p>}
      {entries.isError && <p role="alert">Unable to load write-offs.</p>}
      {entries.data?.length === 0 && <p>No write-offs recorded.</p>}
      {entries.data?.map((entry) => <div key={entry.id} className="space-y-2 rounded-md border p-3 text-sm">
        <p className="font-medium">{formatCurrency(entry.amount)} · {entry.reversalJournalId ? "Reversed" : "Posted"}</p>
        <p>{entry.reason} · Journal #{entry.journalId} · {formatDateTime(entry.createdAt)}</p>
        {!entry.reversalJournalId && hasPermission("customers.write_off") && <form className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const reason = new FormData(event.currentTarget).get("reason");
            void act(`${path}/${entry.id}/reverse`, "reverse receivable write-off", { reason });
          }}>
          <label>Reversal reason<Input required name="reason" minLength={3} maxLength={500} /></label>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>Reverse write-off</Button>
        </form>}
      </div>)}
      {invoice.outstandingAmount > 0 && hasPermission("customers.write_off") && <form className="space-y-2 border-t pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const payload = { amount: Number(form.get("amount")), reason: String(form.get("reason") ?? "").trim() };
          const signature = JSON.stringify(payload);
          if (request.current?.signature !== signature) request.current = { signature, id: createRequestUuid() };
          void act(path, "receivable write-off", { ...payload, requestId: request.current.id });
        }}>
        <label>Amount to write off<Input required type="number" name="amount" min="0.01" step="0.01" /></label>
        <label>Write-off reason<Input required name="reason" minLength={3} maxLength={500} /></label>
        <Button type="submit" disabled={busy}>Record write-off</Button>
      </form>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}
