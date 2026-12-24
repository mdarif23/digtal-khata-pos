import { useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDate } from "@/lib/format";
import {
  changeSteadfastCodRefund, getSteadfastRefundAccounts, payoutQueryKey, steadfastCodRefundQueueKey,
  type CodRefundAction, type CodRefundMethod, type SslcommerzPayoutDetail, type SteadfastCodRefund,
} from "../sslcommerzPayouts.api";

const money = (poisha: number) => formatCurrency(poisha / 100);

export function canEditSteadfastCodRefund(payout: SslcommerzPayoutDetail) {
  return Boolean(payout.completedAt && !payout.reversal && payout.journal?.status === "posted");
}

function CodRefundReversalActions({ refund, pending, change }: {
  refund: SteadfastCodRefund; pending: boolean; change: (request: CodRefundAction) => void;
}) {
  const { hasPermission } = usePermissions();
  const [editing, setEditing] = useState(false);
  const [entryDate, setEntryDate] = useState("");
  const [reason, setReason] = useState("");
  const remaining = refund.amountPoisha - refund.reversedPoisha;
  const [amount, setAmount] = useState(() => (remaining / 100).toFixed(2));
  const [reference, setReference] = useState("");
  const [recovered, setRecovered] = useState(false);
  const approval = refund.recoveries.find((item) => !item.postedAt);
  const amountPoisha = /^\d+(\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : 0;
  const validAmount = Number.isSafeInteger(amountPoisha) && amountPoisha > 0 && amountPoisha <= remaining;
  const refundId = refund.id;
  const entryDateId = `cod-refund-reversal-date-${refundId}`;
  const reasonId = `cod-refund-reversal-reason-${refundId}`;
  const amountId = `cod-refund-reversal-amount-${refundId}`;
  const referenceId = `cod-refund-reversal-reference-${refundId}`;
  if (approval) return (
    <div className="space-y-2">
      <p>{money(approval.amountPoisha)} reversal approved for {formatDate(approval.entryDate)}
        {approval.recoveryReference && ` · ${approval.recoveryReference}`}</p>
      <p>{approval.reason}</p>
      {!approval.recoveryReference && <p>Reopen this approval to add a return reference.</p>}
      {approval.recoveryReference && hasPermission("finance.journal.reverse") && <label className="flex items-center gap-2">
        <input type="checkbox" checked={recovered} onChange={(event) => setRecovered(event.target.checked)} />
        {refund.method === "bank" ? "The approved amount is back in the original bank account"
          : "The customer returned the approved amount in cash"}
      </label>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={pending} onClick={() => {
          setEditing(false);
          setRecovered(false);
          change({ action: "reversal/approval", approved: false, refundId, recoveryId: approval.id });
        }}>Reopen refund reversal approval</Button>
        {approval.recoveryReference && hasPermission("finance.journal.reverse") && <Button size="sm" disabled={pending || !recovered}
          onClick={() => change({ action: "reversal/post", refundId, recoveryId: approval.id, method: refund.method, fundsRecovered: true })}>Post refund reversal</Button>}
      </div>
    </div>
  );
  if (!editing) return <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Review refund reversal</Button>;
  return (
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault();
      if (!validAmount) return;
      change({ action: "reversal/approval", approved: true, refundId, reason: reason.trim(), entryDate, amountPoisha, recoveryReference: reference.trim() });
    }}>
      <Label htmlFor={amountId}>Returned amount (BDT)</Label>
      <Input id={amountId} inputMode="decimal" value={amount} required onChange={(event) => setAmount(event.target.value)} />
      <p className="text-muted-foreground">Remaining paid on this refund · {money(remaining)}</p>
      <Label htmlFor={referenceId}>{refund.method === "bank" ? "Bank return reference" : "Cash return receipt reference"}</Label>
      <Input id={referenceId} maxLength={120} value={reference} required onChange={(event) => setReference(event.target.value)} />
      <Label htmlFor={entryDateId}>Reversal date</Label>
      <Input id={entryDateId} type="date" min={refund.journalEntryDate ?? undefined} value={entryDate} required onChange={(event) => setEntryDate(event.target.value)} />
      <Label htmlFor={reasonId}>Reversal reason</Label>
      <Textarea id={reasonId} value={reason} maxLength={500} required onChange={(event) => setReason(event.target.value)} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending || !validAmount || !reference.trim() || !entryDate || !reason.trim()}>Approve refund reversal</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form>
  );
}

export function SteadfastCodRefundLine({ payoutId, line, canEdit, allowReversal = true }: {
  payoutId: number; line: SslcommerzPayoutDetail["lines"][number]; canEdit: boolean; allowReversal?: boolean;
}) {
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const userId = useSessionStore((state) => state.user?.id);
  const [method, setMethod] = useState<CodRefundMethod>("cash");
  const [bankId, setBankId] = useState("");
  const [reason, setReason] = useState("");
  const [bankReference, setBankReference] = useState("");
  const [unpaid, setUnpaid] = useState(false);
  const latestRefund = line.codRefund;
  const refund = latestRefund && !latestRefund.postedAt ? latestRefund : null;
  const attempts = latestRefund ? [latestRefund, ...(line.codRefundHistory ?? [])] : [];
  const postedRefunds = attempts.filter(({ postedAt }) => postedAt !== null);
  const payable = line.codRefundPayablePoisha ?? 0;
  const canPost = hasPermission("finance.journal.post");
  const accounts = useQuery({
    queryKey: [...payoutQueryKey("steadfast"), "refund-accounts"],
    queryFn: getSteadfastRefundAccounts,
    enabled: canEdit && !refund && payable > 0 && method === "bank",
  });
  const change = useMutation({
    mutationFn: (request: CodRefundAction) => changeSteadfastCodRefund(payoutId, line.id, request),
    onSuccess: async (result, request) => {
      const detailKey = [...payoutQueryKey("steadfast"), "detail", payoutId];
      queryClient.setQueryData(detailKey, result);
      setUnpaid(false);
      if (request.action === "post" || request.action === "reversal/post") {
        setBankReference("");
        toast.add({ type: "success", title: request.action === "post" ? "Customer COD refund recorded" : "Refund reversed and payable restored" });
        void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
      }
      void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      await queryClient.invalidateQueries({ queryKey: detailKey });
    },
    onError: (error) => {
      const message = isAxiosError<{ message?: string }>(error) ? error.response?.data?.message : undefined;
      toast.add({ type: "error", title: message ?? "Unable to update the COD refund." });
      void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      void queryClient.invalidateQueries({ queryKey: [...payoutQueryKey("steadfast"), "detail", payoutId] });
    },
  });
  const transferId = `cod-refund-transfer-${line.id}`;
  const reasonId = `cod-refund-reason-${line.id}`;
  return (
    <div id={`cod-refund-line-${line.id}`} tabIndex={-1} className="scroll-mt-4 space-y-2 border-t pt-3">
      <p className="font-medium">
        {line.saleId && hasPermission("orders.view")
          ? <Link className="underline underline-offset-2" to={`/online-orders/${line.saleId}`}>Sale #{line.saleId}</Link>
          : `Sale #${line.saleId}`}
        {" · "}Consignment {line.reference} · {money(line.grossPoisha)}
      </p>
      {postedRefunds.map((attempt) => <div key={attempt.id} className="space-y-2 rounded-md border p-3">
        <p>{money(attempt.amountPoisha)} refunded · {attempt.method === "cash" ? "Cash" : attempt.bankAccountName ?? "Bank transfer"}
          {" · Journal "}{attempt.journalEntryNo}{attempt.bankReference && ` · Transfer ${attempt.bankReference}`}</p>
        {attempt.reversedPoisha > 0 && <p>{money(attempt.amountPoisha - attempt.reversedPoisha)} remains paid</p>}
        {attempt.recoveries.filter((item) => item.postedAt).map((item) => <p key={item.id}>
          {money(item.amountPoisha)} returned · {formatDate(item.entryDate)} · Journal {item.journalEntryNo}
          {item.recoveryReference && ` · ${item.recoveryReference}`} · {item.reason}
        </p>)}
        {allowReversal && canEdit && !attempt.reversalPostedAt && <CodRefundReversalActions key={attempt.reversedPoisha}
          refund={attempt} pending={change.isPending} change={change.mutate} />}
      </div>)}
      {canEdit && (!refund ? payable > 0 && (
        <form className="space-y-2" onSubmit={(event) => {
          event.preventDefault();
          const approval = { action: "approval", approved: true, previousRefundId: latestRefund?.id ?? null,
            reason: reason.trim(), expectedAmountPoisha: payable } as const;
          change.mutate(method === "cash" ? { ...approval, method } : { ...approval, method, bankAccountId: Number(bankId) });
        }}>
          <Select value={method} onValueChange={(value) => { if (value === "cash" || value === "bank") setMethod(value); }}>
            <SelectTrigger aria-label="Refund method" className="w-56"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="cash">Cash</SelectItem>
              <SelectItem value="bank">Bank transfer</SelectItem>
            </SelectContent>
          </Select>
          {method === "bank" && (
            <Select value={bankId} onValueChange={(value) => setBankId(value ?? "")}>
              <SelectTrigger aria-label="Refund bank account" className="w-56"><SelectValue placeholder="Choose bank account" /></SelectTrigger>
              <SelectContent>{accounts.data?.map(({ id, name }) => <SelectItem key={id} value={String(id)}>{name}</SelectItem>)}</SelectContent>
            </Select>
          )}
          {method === "bank" && accounts.isError && <p>Unable to load refund bank accounts.</p>}
          {method === "bank" && accounts.data?.length === 0 && <p>No active BDT bank accounts are available.</p>}
          <Label htmlFor={reasonId}>Approval reason</Label>
          <Textarea id={reasonId} value={reason} maxLength={500} required onChange={(event) => setReason(event.target.value)} />
          <Button type="submit" size="sm" disabled={change.isPending || !reason.trim() || (method === "bank" && !bankId)}>
            {latestRefund ? `Approve replacement refund of ${money(payable)}` : "Approve refund"}
          </Button>
        </form>
      ) : (
        <>
          <p>{money(refund.amountPoisha)} · {refund.claimedAt ? "Refund in progress" : "Refund approved"}
            {" · "}{refund.method === "cash" ? "Cash" : refund.bankAccountName || "Bank transfer"}</p>
          <p className="text-muted-foreground">{refund.reason}</p>
          {refund.claimedBy === null ? (
            <div className="flex flex-wrap gap-2">
              {canPost && <Button size="sm" disabled={change.isPending}
                onClick={() => change.mutate({ action: "claim", refundId: refund.id, method: refund.method })}>Start refund</Button>}
              <Button size="sm" variant="outline" disabled={change.isPending}
                onClick={() => change.mutate({ action: "approval", approved: false, refundId: refund.id })}>Reopen approval</Button>
            </div>
          ) : canPost && refund.claimedBy === userId ? (
            <form className="space-y-2" onSubmit={(event) => {
              event.preventDefault();
              change.mutate(refund.method === "cash" ? { action: "post", method: "cash", refundId: refund.id }
                : { action: "post", method: "bank", refundId: refund.id, bankReference: bankReference.trim() });
            }}>
              <p>{refund.method === "cash" ? "Hand the approved amount to the customer, then record the refund."
                : "Send the approved amount from the bank account shown above, then record the transfer."}</p>
              {refund.method === "bank" && <>
                <Label htmlFor={transferId}>Bank transfer reference</Label>
                <Input id={transferId} maxLength={120} required value={bankReference} onChange={(event) => setBankReference(event.target.value)} />
              </>}
              <Button type="submit" size="sm" disabled={change.isPending || unpaid || (refund.method === "bank" && !bankReference.trim())}>Record refund payment</Button>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={unpaid} onChange={(event) => setUnpaid(event.target.checked)} />
                  The customer has not been paid
                </label>
                <Button type="button" size="sm" variant="outline" disabled={change.isPending || !unpaid}
                  onClick={() => change.mutate({ action: "release", refundId: refund.id, unpaid: true })}>Release claim</Button>
              </div>
            </form>
          ) : <p>The staff member who started this refund can record the payment or release the unpaid claim.</p>}
        </>
      ))}
    </div>
  );
}
