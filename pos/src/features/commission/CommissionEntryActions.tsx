import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatCurrency } from "@/features/reports/utils/reportUtils";
import type { CommissionEntryRow } from "./commission.api";

type Settlement = { id: number; amount: string; recoveredAmount: string; reference: string; settledOn: string | null; reversedAt: string | null; createdAt: string };
type Change = { kind: "adjustment"; key: string } | { kind: "reversal"; settlement: Settlement }
  | { kind: "recovery"; settlement: Settlement; key: string } | { kind: "legacy" } | { kind: "review-hold" };

export function CommissionEntryActions({ entry, onChange }: { entry: CommissionEntryRow; onChange: () => void }) {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const canPay = hasPermission("commission.manage") && hasPermission("payroll.pay");
  const canCorrect = hasPermission("commission.manage") && hasPermission("payroll.approve") && userId !== entry.salespersonUserId;
  const [history, setHistory] = useState(false);
  const [change, setChange] = useState<Change | null>(null);
  const [amount, setAmount] = useState("");
  const [direction, setDirection] = useState<"increase" | "reduction">("increase");
  const [reason, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [journalId, setJournalId] = useState("");
  const [unbooked, setUnbooked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const settlements = useQuery({
    queryKey: ["commission-settlements", businessId, userId, entry.id], enabled: canPay && history,
    queryFn: async () => (await api.get<{ data: Settlement[] }>(`/commission/entries/${entry.id}/settlements`)).data.data,
  });

  function open(next: Change) {
    setReason("");
    setAmount("");
    setReference("");
    setJournalId("");
    setUnbooked(false);
    setError("");
    setChange(next);
  }

  async function save() {
    if (!change) return;
    setSaving(true);
    setError("");
    try {
      if (change.kind === "reversal") {
        await api.post(`/commission/settlements/${change.settlement.id}/reverse`, { reason: reason.trim() });
        void settlements.refetch();
      } else if (change.kind === "recovery") {
        await api.post(`/commission/settlements/${change.settlement.id}/recoveries`, {
          clientKey: change.key, amount: Number(amount), reason: reason.trim(), reference: reference.trim(),
        });
        void settlements.refetch();
      } else if (change.kind === "legacy") {
        await api.post(`/commission/entries/${entry.id}/reconcile-legacy`, {
          amount: Number(amount), reason: reason.trim(), ...(journalId ? { journalId: Number(journalId) } : {}),
        });
      } else if (change.kind === "review-hold") {
        await api.post(`/commission/entries/${entry.id}/review-hold`, { action: entry.reviewHeld ? "release" : "hold", reason: reason.trim() });
      } else {
        await api.post(`/commission/entries/${entry.id}/adjustments`, {
          clientKey: change.key, [direction]: Number(amount), reason: reason.trim(),
        });
      }
      setChange(null);
      onChange();
    } catch (cause) {
      const message = (cause as { response?: { data?: { message?: unknown } } } | null)?.response?.data?.message;
      setError(typeof message === "string" ? message : "The commission change could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  if (entry.amount <= 0 || entry.status === "calculated") return null;
  return <div className="mt-1 grid gap-2">
    <div className="flex flex-wrap gap-1">
      {canCorrect && <Button size="sm" variant="outline" onClick={() => open({ kind: "adjustment", key: crypto.randomUUID() })}>Record correction</Button>}
      {canCorrect && hasPermission("audit.view") && (entry.reviewHeld || entry.status === "pending" || entry.status === "approved" || entry.status === "payable") &&
        <Button size="sm" variant="outline" onClick={() => open({ kind: "review-hold" })}>{entry.reviewHeld ? "Release review hold" : "Hold for review"}</Button>}
      {canCorrect && entry.legacyApproval && <Button size="sm" variant="outline" onClick={() => open({ kind: "legacy" })}>Reconcile historical approval</Button>}
      {canPay && <Button size="sm" variant="ghost" aria-expanded={history} onClick={() => setHistory(!history)}>Payment history</Button>}
    </div>
    {history && <div className="grid gap-1">
      {settlements.isPending && <p role="status">Loading payments…</p>}
      {settlements.isError && <p role="alert">Payments could not be loaded.</p>}
      {settlements.data?.length === 0 && <p>No standalone payments recorded.</p>}
      {settlements.data?.map((row) => <div key={row.id} className="flex flex-wrap items-center gap-2">
        <span>{row.settledOn ?? row.createdAt.slice(0, 10)} · {row.reference} · {formatCurrency(Number(row.amount))}</span>
        {Number(row.recoveredAmount) > 0 && <span>Recovered {formatCurrency(Number(row.recoveredAmount))}</span>}
        {row.reversedAt ? <span>Reversed</span> : userId !== entry.salespersonUserId && Number(row.amount) > Number(row.recoveredAmount) && <>
          <Button size="sm" variant="outline" onClick={() => open({ kind: "reversal", settlement: row })}>Record returned funds</Button>
          {Number(entry.overpaid) > 0 && <Button size="sm" variant="outline"
            onClick={() => open({ kind: "recovery", settlement: row, key: crypto.randomUUID() })}>Record partial recovery</Button>}
        </>}
      </div>)}
    </div>}
    <Dialog open={change !== null} onOpenChange={(isOpen) => { if (!isOpen && !saving) setChange(null); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{change?.kind === "legacy" ? "Reconcile historical approval"
          : change?.kind === "review-hold" ? entry.reviewHeld ? "Release review hold" : "Hold commission for review"
          : change?.kind === "recovery" ? "Record partial commission recovery"
            : change?.kind === "reversal" ? "Record returned commission payment" : "Correct commission"}</DialogTitle></DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          {change?.kind === "reversal" && <p>Record the return of {formatCurrency(Number(change.settlement.amount) - Number(change.settlement.recoveredAmount))} to the original payment account.</p>}
          {change?.kind === "adjustment" && <>
            <Label htmlFor="commission-correction-direction">Direction</Label>
            <select id="commission-correction-direction" className="rounded border bg-background p-2" value={direction}
              onChange={(event) => setDirection(event.target.value === "reduction" ? "reduction" : "increase")}>
              <option value="increase">Increase for approval</option><option value="reduction">Reduce commission</option>
            </select>
          </>}
          {change && change.kind !== "reversal" && change.kind !== "review-hold" && <>
            <Label htmlFor="commission-correction-amount">Amount</Label>
            <Input id="commission-correction-amount" type="number" min="0.01" step="0.01" required value={amount}
              onChange={(event) => setAmount(event.target.value)} />
          </>}
          {change?.kind === "recovery" && <>
            <Label htmlFor="commission-recovery-reference">Receipt reference</Label>
            <Input id="commission-recovery-reference" required maxLength={120} value={reference} onChange={(event) => setReference(event.target.value)} />
          </>}
          {change?.kind === "legacy" && <>
            <Label htmlFor="commission-legacy-journal">Existing accrual journal ID</Label>
            <Input id="commission-legacy-journal" type="number" min="1" step="1" value={journalId} onChange={(event) => setJournalId(event.target.value)} />
            {!journalId && <label className="flex items-center gap-2"><input type="checkbox" checked={unbooked} onChange={(event) => setUnbooked(event.target.checked)} />
              I verified the balance is unpaid and has no existing accrual.</label>}
          </>}
          <Label htmlFor="commission-correction-reason">Reason</Label>
          <Input id="commission-correction-reason" required minLength={5} maxLength={500} value={reason}
            onChange={(event) => setReason(event.target.value)} />
          {error && <p role="alert">{error}</p>}
          <DialogFooter><Button type="submit" disabled={saving || reason.trim().length < 5 || (change?.kind === "legacy" && !journalId && !unbooked)}>{saving ? "Saving…" : "Save"}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </div>;
}
