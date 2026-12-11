import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { getPaymentAccountsApi, getBalancesApi } from "@/features/finance/finance.api";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { CommissionEntryRow } from "./commission.api";

export function CommissionBatchDialog({ entries, mode, close, saved }: {
  entries: CommissionEntryRow[];
  mode: "approval" | "settlement";
  close: () => void;
  saved: () => void;
}) {
  const payment = mode === "settlement";
  const [date, setDate] = useState("");
  const [reference, setReference] = useState("");
  const [accountId, setAccountId] = useState("");
  const [amounts, setAmounts] = useState(() => entries.map((entry) => entry.outstanding));
  const [clientKey] = useState(() => crypto.randomUUID());
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  const accounts = useQuery({ queryKey: ["commission-batch-accounts", clientKey], queryFn: getPaymentAccountsApi, enabled: payment });
  const balances = useQuery({ queryKey: ["commission-batch-balances", clientKey], queryFn: () => getBalancesApi(), enabled: payment });
  const account = accounts.data?.find((item) => item.id === Number(accountId));
  const available = balances.data?.find((item) => item.accountId === account?.glAccountId);
  const allocations = entries.map((entry, index) => ({ entryId: entry.id, amount: Number(amounts[index]) }));
  const valid = entries.length > 0 && (!payment || (!!account && reference.trim().length > 0
    && allocations.every(({ amount }, index) => Number.isFinite(amount) && amount > 0 && amount <= Number(entries[index]?.outstanding))));
  const total = payment ? allocations.reduce((sum, row) => sum + (row.amount || 0), 0)
    : entries.reduce((sum, row) => sum + Number(row.amount), 0);

  async function submit() {
    if (!valid) return;
    setActing(true);
    setError("");
    try {
      if (payment && account) {
        await api.post("/commission/settlement-batches", { clientKey, reference: reference.trim(), paymentAccountId: account.id,
          method: account.type === "mfs" ? "mobile" : account.type, allocations, ...(date ? { settledOn: date } : {}) });
      } else {
        await api.post("/commission/approval-batches", { clientKey, entryIds: entries.map((entry) => entry.id), ...(date ? { dueOn: date } : {}) });
      }
      close();
      saved();
    } catch (failure) {
      const response = failure as { response?: { data?: { message?: string } } };
      setError(response.response?.data?.message ?? "The commission batch could not be saved.");
    } finally {
      setActing(false);
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !acting) close(); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{payment ? "Record batch settlement" : "Approve commission batch"}</DialogTitle></DialogHeader>
      <ul className="grid max-h-56 gap-2 overflow-auto text-sm">
        {entries.map((entry, index) => <li key={entry.id} className="flex items-center justify-between gap-3">
          <span>{entry.salespersonName} · #{entry.id}</span>
          {payment ? <Input className="w-28" type="number" step=".01" min=".01" max={entry.outstanding}
            aria-label={`Payment amount for entry ${entry.id}`} value={amounts[index]} onChange={(event) => {
              setAmounts((prior) => prior.map((value, i) => i === index ? event.target.value : value));
            }} /> : <span>{formatCurrency(Number(entry.amount))}</span>}
        </li>)}
      </ul>
      <p className="text-sm font-semibold">Batch total {formatCurrency(total)}</p>
      <Label htmlFor="commission-batch-date">{payment ? "Settlement date" : "Expected payment date"}</Label>
      <Input id="commission-batch-date" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      {payment && <>
        <Label htmlFor="commission-batch-account">Payment account</Label>
        <select id="commission-batch-account" className="rounded border bg-background p-2" value={accountId}
          onChange={(event) => setAccountId(event.target.value)}>
          <option value="">Select an account</option>
          {accounts.data?.filter((row) => row.isActive).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
        {available && <p className="text-sm text-muted-foreground">Ledger balance {formatCurrency(Number(available.balance))}</p>}
        <Label htmlFor="commission-batch-reference">Payment reference</Label>
        <Input id="commission-batch-reference" maxLength={120} value={reference} onChange={(event) => setReference(event.target.value)} />
      </>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter><Button disabled={!valid || acting} onClick={() => void submit()}>
        {payment ? "Record payments" : "Approve batch"}
      </Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
