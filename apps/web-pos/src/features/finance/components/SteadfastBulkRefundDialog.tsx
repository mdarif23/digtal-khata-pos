import { useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { formatCurrency } from "@/lib/format";
import {
  changeSteadfastCodRefundBatch, getSteadfastRefundAccounts, payoutQueryKey, steadfastCodRefundQueueKey,
  type BulkCodRefundAction, type BulkCodRefundRequest, type BulkCodRefundResult, type CodRefundMethod, type CodRefundQueueRow,
} from "../sslcommerzPayouts.api";

export const bulkRefundLabels: Record<BulkCodRefundAction, string> = {
  approval: "Approve refunds",
  claim: "Claim refunds",
  post: "Post refund payments",
};

export function canIncludeRefund(row: CodRefundQueueRow, action: BulkCodRefundAction, userId?: number) {
  if (action === "approval") return row.status === "needs_approval";
  if (!row.approvedRefundId || !row.method) return false;
  return action === "claim" ? row.status === "approved"
    : row.status === "in_progress" && userId !== undefined && row.refundClaimedBy === userId;
}

export function SteadfastBulkRefundDialog({ action, rows, onClose }: {
  action: BulkCodRefundAction; rows: CodRefundQueueRow[]; onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [method, setMethod] = useState<CodRefundMethod>("cash");
  const [bank, setBank] = useState("");
  const [reason, setReason] = useState("");
  const [references, setReferences] = useState<Record<number, string>>({});
  const [fundsPaid, setFundsPaid] = useState(false);
  const [results, setResults] = useState<Record<number, BulkCodRefundResult>>({});
  const remaining = rows.filter(({ lineId }) => !results[lineId]?.success);
  const accounts = useQuery({
    queryKey: [...payoutQueryKey("steadfast"), "refund-accounts"],
    queryFn: getSteadfastRefundAccounts,
    enabled: action === "approval" && method === "bank",
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
    void queryClient.invalidateQueries({ queryKey: payoutQueryKey("steadfast") });
    if (action === "post") void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
  };
  const submit = useMutation({
    mutationFn: changeSteadfastCodRefundBatch,
    onSuccess: (response) => {
      setResults((previous) => ({ ...previous, ...Object.fromEntries(response.map((item) => [item.lineId, item])) }));
      refresh();
      if (response.every(({ success }) => success)) {
        const count = rows.length;
        toast.add({ type: "success", title: `${count} ${count === 1 ? "refund" : "refunds"} ${
          action === "approval" ? "approved" : action === "claim" ? "claimed" : "posted"}` });
        onClose();
      }
    },
    onError: refresh,
  });
  const bankRows = remaining.filter((row) => row.method === "bank");
  const bankReferenceKeys = bankRows.map((row) =>
    `${row.refundBankAccountId}:${references[row.lineId]?.trim().replace(/\s+/g, " ").toUpperCase() ?? ""}`);
  const validBankReferences = bankRows.every((row) => /^[A-Za-z0-9 ._/-]{1,120}$/.test(references[row.lineId]?.trim() ?? ""));
  const duplicateReference = validBankReferences && new Set(bankReferenceKeys).size !== bankReferenceKeys.length;
  const valid = action === "approval" ? !!reason.trim() && (method === "cash" || !!bank)
    : action === "claim" || (fundsPaid && validBankReferences && !duplicateReference);
  const error = isAxiosError<{ message?: string }>(submit.error) ? submit.error.response?.data?.message : undefined;

  function request(): BulkCodRefundRequest {
    if (action === "approval") {
      return {
        action,
        approval: method === "cash" ? { method, reason: reason.trim() } : { method, reason: reason.trim(), bankAccountId: Number(bank) },
        items: remaining.map(({ payoutId, lineId, latestRefundId, payablePoisha }) => ({
          payoutId, lineId, previousRefundId: latestRefundId ?? null, expectedAmountPoisha: payablePoisha,
        })),
      };
    }
    // The queue only opens this dialog for rows with an approved attempt and method.
    const attempts = remaining.map(({ payoutId, lineId, approvedRefundId, method }) => ({
      payoutId, lineId, refundId: approvedRefundId!, method: method!,
    }));
    if (action === "claim") return { action, items: attempts };
    return { action, fundsPaid: true, items: attempts.map(({ method, ...attempt }) => method === "cash"
      ? { ...attempt, method } : { ...attempt, method, bankReference: references[attempt.lineId]!.trim() }) };
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submit.isPending) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{bulkRefundLabels[action]}</DialogTitle>
          <DialogDescription>
            {remaining.length} selected · {formatCurrency(remaining.reduce((sum, row) =>
              sum + (action === "approval" ? row.payablePoisha : row.approvedPoisha ?? 0), 0) / 100)}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (valid && remaining.length && !submit.isPending) submit.mutate(request());
        }}>
          {action === "approval" && <>
            <Select value={method} onValueChange={(value) => { if (value === "cash" || value === "bank") setMethod(value); }}>
              <SelectTrigger aria-label="Batch refund method" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="cash">Cash</SelectItem><SelectItem value="bank">Bank transfer</SelectItem></SelectContent>
            </Select>
            {method === "bank" && <Select value={bank} onValueChange={(value) => setBank(value ?? "")}>
              <SelectTrigger aria-label="Batch refund bank account" className="w-full"><SelectValue placeholder="Choose bank account" /></SelectTrigger>
              <SelectContent>{accounts.data?.map(({ id, name }) => <SelectItem key={id} value={String(id)}>{name}</SelectItem>)}</SelectContent>
            </Select>}
            {method === "bank" && accounts.isError && <p role="alert" className="text-sm text-destructive">Unable to load refund bank accounts.</p>}
            <div className="space-y-1">
              <Label htmlFor="bulk-refund-reason">Approval reason</Label>
              <Textarea id="bulk-refund-reason" value={reason} maxLength={500} required onChange={(event) => setReason(event.target.value)} />
            </div>
          </>}
          {action === "claim" && <p className="text-sm">Claim these refunds before handing over cash or sending bank transfers. Cash refunds use your active location.</p>}
          {action === "post" && <p className="text-sm">Record cash already handed over or transfers already sent. Enter the reference for each bank payment.</p>}
          <ul className="space-y-2">
            {rows.map((row) => {
              const result = results[row.lineId];
              const fieldId = `bulk-refund-reference-${row.lineId}`;
              return <li key={row.lineId} className="space-y-1 rounded-md border p-3 text-sm">
                <p className="font-medium">Consignment {row.consignment} · {formatCurrency(
                  (action === "approval" ? row.payablePoisha : row.approvedPoisha ?? 0) / 100,
                )}</p>
                {action !== "approval" && <p className="text-muted-foreground">
                  {row.method === "cash" ? "Cash" : row.refundBankAccountName ?? "Bank transfer"}
                </p>}
                {result && <p role={result.success ? "status" : "alert"} className={result.success ? "text-muted-foreground" : "text-destructive"}>
                  {result.success ? "Processed" : result.message}
                </p>}
                {action === "post" && row.method === "bank" && !result?.success && <>
                  <Label htmlFor={fieldId}>Transfer reference for {row.consignment}</Label>
                  <Input id={fieldId} required maxLength={120} value={references[row.lineId] ?? ""}
                    onChange={(event) => setReferences((current) => ({ ...current, [row.lineId]: event.target.value }))} />
                </>}
              </li>;
            })}
          </ul>
          {duplicateReference && <p role="alert" className="text-sm text-destructive">Use a different transfer reference for each refund from the same bank account.</p>}
          {action === "post" && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={fundsPaid} onChange={(event) => setFundsPaid(event.target.checked)} />
            I confirm the selected customers have been paid.
          </label>}
          {submit.isError && <p role="alert" className="text-sm text-destructive">
            {error ?? "Unable to confirm the batch outcome. Check the refund statuses before retrying."}
          </p>}
          <Button type="submit" disabled={!valid || !remaining.length || submit.isPending}>
            {submit.isPending ? "Processing…" : bulkRefundLabels[action]}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
