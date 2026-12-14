import { useRef, useState } from "react";
import { isAxiosError } from "axios";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { createRequestUuid } from "@/lib/createRequestUuid";
import { usePermissions } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { recordRegisterRecountApi, verifyRegisterCountApi, type DenominationCount, type RegisterCount } from "../registers.api";
import { ManagerApprovalDialog } from "./ManagerApprovalDialog";
import { DenominationSheet, sheetToPayload } from "./DenominationSheet";

type RecountDetails = { countId: number; requestId: string; countedCash: number; notes: string; countedDenominations: DenominationCount[] | null };
type ApprovalDraft =
  | { operation: "register.verify_count"; payload: { countId: number } }
  | { operation: "register.recount"; payload: RecountDetails };

export function RegisterCountHistory({ counts, sessionId, denominations = [], onUpdated }: {
  counts: RegisterCount[]; sessionId?: number; denominations?: number[]; onUpdated?: () => void;
}) {
  const { hasPermission } = usePermissions();
  const canReview = sessionId !== undefined && hasPermission("cash_register.manage");
  const [draft, setDraft] = useState<ApprovalDraft | null>(null);
  const [recountTarget, setRecountTarget] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  const [sheet, setSheet] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const recountRequest = useRef<{ signature: string; id: string } | null>(null);
  const countedCash = Number(amount);
  const validAmount = amount.trim() !== "" && Number.isFinite(countedCash) && countedCash >= 0;

  async function applyApproval(approval: ApprovalDraft, token: string) {
    if (sessionId === undefined) return;
    setBusy(true);
    try {
      if (approval.operation === "register.recount") {
        await recordRegisterRecountApi(sessionId, { ...approval.payload, approvalToken: token });
        setRecountTarget(null);
        recountRequest.current = null;
      } else {
        await verifyRegisterCountApi(sessionId, approval.payload.countId, token);
      }
      toast.add({ type: "success", title: approval.operation === "register.recount" ? "Recount recorded" : "Count verified" });
      onUpdated?.();
    } catch (error) {
      const message = isAxiosError<{ message?: string }>(error) ? error.response?.data?.message : undefined;
      toast.add({ type: "error", title: message ?? "Unable to submit count review." });
    } finally {
      setBusy(false);
    }
  }

  if (!counts.length) return null;
  return (
    <details className="rounded-lg border p-3">
      <summary className="cursor-pointer font-medium">Cash count history</summary>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Count</TableHead>
            <TableHead className="text-right">Expected</TableHead>
            <TableHead className="text-right">Counted</TableHead>
            <TableHead className="text-right">Variance</TableHead>
            {canReview && <TableHead>Review</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {counts.map((count) => (
            <TableRow key={count.id}>
              <TableCell>
                {count.kind === "close" ? "Closing count" : count.kind === "recount" ? "Recount" : "Mid-shift count"}
                {count.createdAt && <p className="text-xs text-muted-foreground">{formatDateTime(count.createdAt)}</p>}
                {count.notes && <p className="text-xs text-muted-foreground">{count.notes}</p>}
                {count.countedDenominations?.length ? (
                  <p className="text-xs text-muted-foreground">
                    {count.countedDenominations.map(({ value, count: quantity }) => `৳${value} × ${quantity}`).join(", ")}
                  </p>
                ) : null}
              </TableCell>
              <TableCell className="text-right">{formatCurrency(count.expectedCash)}</TableCell>
              <TableCell className="text-right">{formatCurrency(count.countedCash)}</TableCell>
              <TableCell className="text-right">{formatCurrency(count.difference)}</TableCell>
              {canReview && <TableCell>
                {count.verified ? <span className="text-sm text-muted-foreground">Verified</span> : count.countId && count.kind !== "mid_shift" && (
                  <Button type="button" size="sm" variant="outline" disabled={busy}
                    onClick={() => setDraft({ operation: "register.verify_count", payload: { countId: count.countId! } })}>Verify</Button>
                )}
                {count.kind === "close" && count.currentShift && count.countId && (
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => {
                    setRecountTarget(count.countId!);
                    setAmount("");
                    setNotes("");
                    setSheet({});
                  }}>Recount</Button>
                )}
              </TableCell>}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {canReview && recountTarget !== null && <form className="grid gap-3 border-t pt-3" onSubmit={(event) => {
        event.preventDefault();
        if (!validAmount || notes.trim().length < 3) return;
        const details = {
          countId: recountTarget, countedCash: Math.round((countedCash + Number.EPSILON) * 100) / 100,
          notes: notes.trim(), countedDenominations: sheetToPayload(denominations, sheet) ?? null,
        };
        const signature = JSON.stringify(details);
        if (recountRequest.current?.signature !== signature) recountRequest.current = { signature, id: createRequestUuid() };
        setDraft({ operation: "register.recount", payload: { ...details, requestId: recountRequest.current.id } });
      }}>
        <div className="grid gap-1">
          <Label htmlFor="recount-cash">Recounted cash</Label>
          <Input id="recount-cash" type="number" min={0} step={0.01} value={amount} onChange={(event) => setAmount(event.target.value)} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="recount-reason">Reason for recount</Label>
          <Input id="recount-reason" maxLength={500} value={notes} onChange={(event) => setNotes(event.target.value)} />
        </div>
        {denominations.length > 0 && <DenominationSheet denominations={denominations} counts={sheet} onCountsChange={setSheet} />}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || !validAmount || notes.trim().length < 3}>Approve recount</Button>
          <Button type="button" variant="outline" onClick={() => setRecountTarget(null)}>Cancel</Button>
        </div>
      </form>}
      {draft && sessionId !== undefined && <ManagerApprovalDialog
        open onOpenChange={(visible) => { if (!visible) setDraft(null); }}
        opType={draft.operation} opLabel={draft.operation === "register.recount" ? "record a register recount" : "verify a register count"}
        entityType="register_session" entityId={sessionId} payload={draft.payload}
        onApproved={(token) => { void applyApproval(draft, token); }} />}
    </details>
  );
}
