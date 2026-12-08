import { useEffect, useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { EmptyState } from "@/components/common/EmptyState";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { formatCurrency, formatDate, formatDateTime, formatNumber } from "@/lib/format";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionStore } from "@/auth/sessionStore";
import { SteadfastRefundFollowUp } from "../components/SteadfastRefundFollowUp";
import {
  changeSteadfastCodRefund, getSteadfastRefundAccounts, type CodRefundAction, type CodRefundMethod, type SteadfastCodRefund,
  downloadPayoutTemplate, getPayout, getPayoutPostingAccounts, importNativeSettlement, importPayout, inspectNativeSettlement,
  listPayouts, postPayout, postSteadfastReversal, rematchPayout, setPayoutApproval, setSteadfastReversalApproval,
  steadfastCodRefundQueueKey, steadfastCodRefundQueuePath,
  type NonBankApproval, type PayoutImportKind, type PayoutLineKind, type PayoutLineStatus, type PayoutProvider, type PayoutStatus, type SslcommerzPayoutDetail,
} from "../sslcommerzPayouts.api";

const payoutQueryKey = (provider: PayoutProvider) => ["finance", `${provider}-payouts`] as const;
const payoutLabels: Record<PayoutStatus, string> = {
  awaiting_settlement: "Awaiting settlement",
  awaiting_deposit: "Awaiting deposit",
  partial_deposit: "Partially deposited",
  awaiting_debit: "Awaiting bank debit",
  partial_debit: "Partially debited",
  review: "Needs review",
  matched: "Matched",
  zero_net: "Zero net",
  carry_forward: "Carry forward",
};
const lineLabels: Record<PayoutLineStatus, string> = {
  matched: "Matched",
  reported_fee: "Reported fee",
  reported_adjustment: "Reported adjustment",
  missing: "No local match",
  amount_mismatch: "Amount differs",
  ambiguous: "Multiple local matches",
  duplicate: "Already matched",
  order_not_delivered: "Order needs delivery review",
  already_collected: "COD already collected",
  unverified_collection: "Original COD journal needs review",
};
const lineKinds: Record<PayoutLineKind, string> = {
  payment: "Payment", refund: "Refund", fee: "Fee", return_fee: "Courier return fee", adjustment_debit: "Adjustment deduction", adjustment_credit: "Adjustment credit",
  chargeback: "Chargeback", chargeback_reversal: "Chargeback recovery", balance_offset: "Prior balance applied",
};
const money = (poisha: number | null) => poisha === null ? "—" : formatCurrency(poisha / 100);

function showError(error: unknown, fallback: string) {
  const message = isAxiosError<{ message?: string }>(error) ? error.response?.data?.message
    : error instanceof Error ? error.message : undefined;
  toast.add({ type: "error", title: message || fallback });
}

function PayoutApprovalActions({ payout, provider }: { payout: SslcommerzPayoutDetail; provider: PayoutProvider }) {
  const queryClient = useQueryClient();
  const payoutKey = payoutQueryKey(provider);
  const providerName = provider === "steadfast" ? "Steadfast" : "SSLCommerz";
  const manualReview = payout.lines.some(({ manualCollections }) => manualCollections?.length) && (
    <p className="text-sm text-muted-foreground">
      Confirm that the listed manual payments represent COD from this Steadfast payout before approving.
    </p>
  );
  const unexpectedCod = payout.lines.reduce((total, line) => total + (line.unexpectedCod ? line.grossPoisha : 0), 0);
  const returnedOrderReview = unexpectedCod > 0 && (
    <p className="text-sm text-muted-foreground">
      Posting this payout records {money(unexpectedCod)} of unexpected COD in Customer Refunds Payable.
    </p>
  );
  const { hasPermission } = usePermissions();
  const canPost = hasPermission("finance.journal.post");
  const [banks, setBanks] = useState<Record<number, string | null>>({});
  const [settlementDate, setSettlementDate] = useState("");
  const [carryReference, setCarryReference] = useState("");
  const accounts = useQuery({
    queryKey: [...payoutKey, "bank-accounts"],
    queryFn: () => getPayoutPostingAccounts(provider),
    enabled: canPost && payout.approvedAt !== null && payout.completedAt === null && payout.nonBankDisposition === null,
  });
  const refresh = (result: SslcommerzPayoutDetail) => {
    queryClient.setQueryData([...payoutKey, "detail", result.id], result);
    return queryClient.invalidateQueries({ queryKey: [...payoutKey, "list"] });
  };
  const approval = useMutation({
    mutationFn: ({ approved, nonBank }: { approved: boolean; nonBank?: NonBankApproval }) => setPayoutApproval(payout.id, approved, provider, nonBank),
    onSuccess: (result) => {
      toast.add({ type: "success", title: result.approvedAt ? "Payout approved" : "Payout approval reopened" });
      return refresh(result);
    },
    onError: (error) => showError(error, "Unable to change payout approval."),
  });
  const post = useMutation({
    mutationFn: () => postPayout(payout.id, payout.deposits.map(({ id }) => ({ depositId: id, bankAccountId: Number(banks[id]) })), provider),
    onSuccess: (result) => {
      toast.add({ type: "success", title: "Payout posted" });
      if (provider === "steadfast") {
        void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
        void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      }
      return refresh(result);
    },
    onError: (error) => showError(error, "Unable to post the payout."),
  });

  if (payout.completedAt !== null) {
    if (!payout.nonBankDisposition) return null;
    return (
      <div className="rounded-md border p-3 text-sm">
        <p>{payout.nonBankDisposition === "carry_forward" ? `Carried forward ${money(payout.carriedPoisha)}` : "Completed without bank movement"} · {formatDate(payout.settlementDate)}</p>
        {payout.carryForwardReference && <p>Provider reference {payout.carryForwardReference}</p>}
        {payout.journal && <p>Journal {payout.journal.entryNo} · {payout.journal.status === "reversed" ? "Reversed" : "Posted"}</p>}
      </div>
    );
  }
  if (!payout.approvedAt) {
    if (payout.status === "matched") {
      return <div className="space-y-2">
        {manualReview}
        {returnedOrderReview}
        <Button type="button" onClick={() => approval.mutate({ approved: true })} disabled={approval.isPending}>Approve payout</Button>
      </div>;
    }
    if (payout.status !== "zero_net" && payout.status !== "awaiting_debit") return null;
    const carry = payout.status === "awaiting_debit";
    return (
      <form className="space-y-3 rounded-md border p-3" onSubmit={(event) => {
        event.preventDefault();
        if (approval.isPending || !settlementDate || (carry && !carryReference.trim())) return;
        const nonBank: NonBankApproval = carry ? { kind: "carry_forward", settlementDate, reference: carryReference.trim() } : { kind: "zero_net", settlementDate };
        approval.mutate({ approved: true, nonBank });
      }}>
        <p className="text-sm">{carry ? `Import the bank debit, or approve a carry-forward confirmed by ${providerName}.` : "Confirm the settlement date to approve without a bank movement."}</p>
        {manualReview}
        {returnedOrderReview}
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="payout-settlement-date">Settlement date</Label>
            <Input id="payout-settlement-date" type="date" value={settlementDate} onChange={(event) => setSettlementDate(event.target.value)} required />
          </div>
          {carry && <div className="space-y-1">
            <Label htmlFor="payout-carry-reference">Provider confirmation reference</Label>
            <Input id="payout-carry-reference" value={carryReference} onChange={(event) => setCarryReference(event.target.value)} maxLength={120} required />
          </div>}
          <Button type="submit" disabled={approval.isPending}>{carry ? "Approve carry-forward" : "Approve zero-net settlement"}</Button>
        </div>
      </form>
    );
  }
  const canSubmit = payout.deposits.length > 0 && payout.deposits.every(({ id }) => banks[id]);
  return (
    <section className="space-y-3 rounded-md border px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm">Approved {formatDateTime(payout.approvedAt)}</p>
        <Button type="button" size="sm" variant="outline" disabled={approval.isPending || post.isPending}
          onClick={() => approval.mutate({ approved: false })}>Reopen approval</Button>
      </div>
      {payout.nonBankDisposition && <p className="text-sm">{payout.nonBankDisposition === "carry_forward" ? `Carry forward to ${providerName} payable` : "Zero net without bank movement"} · {formatDate(payout.settlementDate)}
        {payout.carryForwardReference && ` · ${payout.carryForwardReference}`}</p>}
      {returnedOrderReview}
      {canPost && payout.nonBankDisposition && (
        <Button type="button" disabled={post.isPending || approval.isPending} onClick={() => post.mutate()}>Post settlement</Button>
      )}
      {canPost && !payout.nonBankDisposition && (
        <form className="space-y-3" onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit && !post.isPending && !approval.isPending) post.mutate();
        }}>
          <div className="grid gap-3 sm:grid-cols-2">
            {payout.deposits.map((deposit) => (
              <div key={deposit.id} className="space-y-1">
                <Label htmlFor={`payout-bank-${deposit.id}`}>{deposit.reference} · {money(deposit.amountPoisha)}</Label>
                <Select value={banks[deposit.id] ?? null} disabled={post.isPending}
                  onValueChange={(value) => setBanks((previous) => ({ ...previous, [deposit.id]: value }))}>
                  <SelectTrigger id={`payout-bank-${deposit.id}`} className="w-full">
                    <SelectValue placeholder="Select a BDT bank account" />
                  </SelectTrigger>
                  <SelectContent>
                    {accounts.data?.map((account) => (
                      <SelectItem key={account.id} value={String(account.id)}>{account.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ))}
          </div>
          <Button type="submit" disabled={!canSubmit || post.isPending || approval.isPending}>Post payout</Button>
          {accounts.isError && <p role="alert" className="text-sm text-destructive">Unable to load bank accounts.</p>}
          {accounts.data?.length === 0 && <p className="text-sm text-muted-foreground">Add an active BDT bank account in Finance to post.</p>}
        </form>
      )}
    </section>
  );
}

function SteadfastReversalActions({ payout }: { payout: SslcommerzPayoutDetail }) {
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const [editing, setEditing] = useState(false);
  const [entryDate, setEntryDate] = useState("");
  const [reason, setReason] = useState("");
  const reversal = payout.reversal;
  const refresh = (result: SslcommerzPayoutDetail) => {
    const key = payoutQueryKey("steadfast");
    queryClient.setQueryData([...key, "detail", result.id], result);
    void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
    return queryClient.invalidateQueries({ queryKey: [...key, "list"] });
  };
  const approval = useMutation({
    mutationFn: (approved: boolean) => setSteadfastReversalApproval(payout.id, approved
      ? { approved: true, entryDate, reason: reason.trim() } : { approved: false }),
    onSuccess: (result) => {
      setEditing(false);
      return refresh(result);
    },
    onError: (error) => showError(error, "Unable to change reversal approval."),
  });
  const post = useMutation({
    mutationFn: () => postSteadfastReversal(payout.id),
    onSuccess: (result) => {
      toast.add({ type: "success", title: "Remittance reversed" });
      void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
      return refresh(result);
    },
    onError: (error) => showError(error, "Unable to post the reversal."),
  });
  if (!payout.completedAt) return null;
  if (reversal?.postedAt) return (
    <section className="space-y-1 rounded-md border p-3 text-sm">
      <p className="font-medium">Reversal posted · {formatDate(reversal.entryDate)}</p>
      <p>{reversal.reason}</p>
      <p>Reversal journals {reversal.journals.map(({ entryNo }) => entryNo).join(", ")}</p>
      {reversal.restoredOrders.filter(({ restoredDuePoisha }) => restoredDuePoisha > 0).map(({ saleId, restoredDuePoisha }) => (
        <p key={saleId}>Sale #{saleId} · {money(restoredDuePoisha)} restored to amount due</p>
      ))}
    </section>
  );
  if (reversal) return (
    <section className="space-y-3 rounded-md border p-3 text-sm">
      <p>Reversal approved for {formatDate(reversal.entryDate)}</p>
      <p>{reversal.reason}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={approval.isPending || post.isPending}
          onClick={() => approval.mutate(false)}>Reopen reversal approval</Button>
        {hasPermission("finance.journal.reverse") && <Button type="button" size="sm" disabled={approval.isPending || post.isPending}
          onClick={() => post.mutate()}>Post coordinated reversal</Button>}
      </div>
    </section>
  );
  const activeRefunds = payout.lines.flatMap(({ codRefund, codRefundHistory }) =>
    [codRefund, ...(codRefundHistory ?? [])].filter((refund) => refund && !refund.reversalPostedAt));
  if (activeRefunds.length) return (
    <p className="text-sm text-muted-foreground">
      {activeRefunds.some((refund) => refund?.postedAt)
        ? "Reverse any recovered customer refunds before reviewing a remittance reversal."
        : "Reopen the customer refund approvals before reviewing a remittance reversal."}
    </p>
  );
  if (!editing) return <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>Review reversal</Button>;
  const earliestDate = [payout.settlementDate, payout.reclassificationJournal?.entryDate, ...payout.deposits.map(({ depositDate }) => depositDate)]
    .filter((date): date is string => Boolean(date)).sort().at(-1);
  return (
    <form className="space-y-3 rounded-md border p-3" onSubmit={(event) => {
      event.preventDefault();
      if (entryDate && reason.trim()) approval.mutate(true);
    }}>
      <p className="text-sm">Posting this reversal will reverse the linked journals and restore any COD balance collected by the payout.</p>
      <div className="space-y-1">
        <Label htmlFor="steadfast-reversal-date">Reversal date</Label>
        <Input id="steadfast-reversal-date" type="date" min={earliestDate} value={entryDate}
          onChange={(event) => setEntryDate(event.target.value)} required />
      </div>
      <div className="space-y-1">
        <Label htmlFor="steadfast-reversal-reason">Reason</Label>
        <Textarea id="steadfast-reversal-reason" value={reason} maxLength={500} required onChange={(event) => setReason(event.target.value)} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={approval.isPending} onClick={() => setEditing(false)}>Cancel</Button>
        <Button type="submit" size="sm" disabled={approval.isPending || !entryDate || !reason.trim()}>Approve reversal</Button>
      </div>
    </form>
  );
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

function SteadfastCodRefundLine({ payoutId, line, canEdit }: {
  payoutId: number; line: SslcommerzPayoutDetail["lines"][number]; canEdit: boolean;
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
    onSuccess: async (_, request) => {
      setUnpaid(false);
      if (request.action === "post" || request.action === "reversal/post") {
        setBankReference("");
        toast.add({ type: "success", title: request.action === "post" ? "Customer COD refund recorded" : "Refund reversed and payable restored" });
        void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
      }
      void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      await queryClient.invalidateQueries({ queryKey: [...payoutQueryKey("steadfast"), "detail", payoutId] });
    },
    onError: (error) => {
      showError(error, "Unable to update the COD refund.");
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
        {canEdit && !attempt.reversalPostedAt && <CodRefundReversalActions key={attempt.reversedPoisha}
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

function SteadfastCodRefunds({ payout }: { payout: SslcommerzPayoutDetail }) {
  if (!payout.completedAt) return null;
  const canEdit = !payout.reversal && payout.journal?.status === "posted";
  const lines = payout.lines.filter(({ unexpectedCod, codRefund }) => unexpectedCod && (canEdit || codRefund?.postedAt));
  if (!lines.length) return null;
  const outstanding = lines.reduce((total, line) => total + (line.codRefundPayablePoisha ?? 0), 0);
  return (
    <section className="space-y-3 rounded-md border p-3 text-sm">
      <h3 className="font-semibold">Customer COD refunds</h3>
      {canEdit && <p>Refunds payable · {money(outstanding)}</p>}
      {lines.map((line) => <SteadfastCodRefundLine key={line.id} payoutId={payout.id} line={line} canEdit={canEdit} />)}
    </section>
  );
}

const sslcommerzNativeFields = [
  { key: "payout", label: "Payout reference", required: true },
  { key: "type", label: "Settlement entry type", required: true },
  { key: "reference", label: "Transaction or fee reference", required: true },
  { key: "gross", label: "Gross amount", required: true },
  { key: "fee", label: "Fee amount", required: true },
  { key: "refundReference", label: "Separate refund reference", required: false },
  { key: "chargebackReference", label: "Separate chargeback event reference", required: false },
  { key: "relatedReference", label: "Original transaction for chargebacks", required: false },
  { key: "originalChargebackReference", label: "Original chargeback for recoveries", required: false },
  { key: "carriedPayoutReference", label: "Carried payout reference for offsets", required: false },
  { key: "currency", label: "Currency", required: false },
] as const;

const steadfastNativeFields = [
  { key: "payout", label: "Payout reference column", required: false },
  { key: "consignment", label: "Consignment ID", required: true },
  { key: "invoice", label: "Merchant invoice", required: true },
  { key: "gross", label: "Gross COD", required: true },
  { key: "fee", label: "Total courier fees including returns", required: false },
  { key: "deliveryFee", label: "Delivery charge", required: false },
  { key: "codFee", label: "COD collection charge", required: false },
  { key: "otherFee", label: "Other fees", required: false },
  { key: "returnFee", label: "Return fee", required: false },
  { key: "net", label: "Net COD per consignment", required: false },
  { key: "priorPayout", label: "Prior payout reference", required: false },
  { key: "balanceOffset", label: "Prior balance applied", required: false },
  { key: "currency", label: "Currency", required: false },
] as const;

function NativeSettlementImport({ provider, onImported }: {
  provider: PayoutProvider;
  onImported: (result: Awaited<ReturnType<typeof importNativeSettlement>>) => void;
}) {
  const steadfast = provider === "steadfast";
  const fields = steadfast ? steadfastNativeFields : sslcommerzNativeFields;
  const [file, setFile] = useState<File | null>(null);
  const [headerRow, setHeaderRow] = useState("1");
  const [lastRow, setLastRow] = useState("");
  const [worksheet, setWorksheet] = useState("");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [payoutReference, setPayoutReference] = useState("");
  const options = { headerRow: Number(headerRow), ...(worksheet && { worksheet }) };
  const inspect = useMutation({
    mutationFn: () => inspectNativeSettlement(file!, provider, options),
    onSuccess: (result) => {
      setWorksheet(result.worksheet);
      setMapping(result.suggestedMapping ?? {});
    },
    onError: (error) => showError(error, "Unable to read the report columns."),
  });
  const upload = useMutation({
    mutationFn: () => importNativeSettlement(file!, provider, {
      ...options,
      ...(lastRow && { lastRow: Number(lastRow) }),
      ...(steadfast && !mapping.payout && { payoutReference: payoutReference.trim() }),
    }, mapping),
    onSuccess: onImported,
    onError: (error) => showError(error, "Unable to import the settlement report."),
  });
  const busy = inspect.isPending || upload.isPending;
  const report = inspect.data?.worksheet === worksheet ? inspect.data : undefined;
  const hasComponentFees = Boolean(mapping.deliveryFee || mapping.codFee || mapping.otherFee);
  const conflictingFees = Boolean(steadfast && mapping.fee && hasComponentFees);
  const incompleteOffset = steadfast && Boolean(mapping.priorPayout) !== Boolean(mapping.balanceOffset);
  const needsReference = steadfast && !mapping.payout;
  const validMapping = fields.every(({ key, required }) => !required || mapping[key])
    && (!needsReference || payoutReference.trim())
    && (!steadfast || Boolean(mapping.fee || mapping.net || mapping.returnFee || hasComponentFees))
    && !conflictingFees && !incompleteOffset;
  return (
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault();
      if (busy || !file) return;
      if (report && validMapping) upload.mutate();
      if (!report) inspect.mutate();
    }}>
      <p className="text-sm text-muted-foreground">{steadfast
        ? "Upload the Steadfast merchant CSV or Excel report with one row per consignment."
        : "Upload a transaction-detail report from the SSLCommerz merchant panel. Include all settlement entries for each payout."}</p>
      <div className="grid items-end gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="native-payout-file">{steadfast ? "Merchant report" : "Settlement report"}</Label>
          <Input id="native-payout-file" type="file" accept=".csv,.xlsx" disabled={busy}
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null);
              setWorksheet("");
              setLastRow("");
              setMapping({});
              setPayoutReference("");
              inspect.reset();
            }} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ssl-native-header">Header row</Label>
          <Input id="ssl-native-header" type="number" min="1" max="100" required value={headerRow} disabled={busy}
            onChange={(event) => { setHeaderRow(event.target.value); setMapping({}); inspect.reset(); }} />
        </div>
        {file?.name.toLowerCase().endsWith(".xlsx") && (
          <div className="space-y-1">
            <Label htmlFor="ssl-native-worksheet">Worksheet</Label>
            <Input id="ssl-native-worksheet" list="ssl-native-sheets" value={worksheet} disabled={busy} placeholder="First worksheet"
              onChange={(event) => { setWorksheet(event.target.value); setMapping({}); }} />
            <datalist id="ssl-native-sheets">
              {inspect.data?.worksheets.map((name) => <option key={name} value={name} />)}
            </datalist>
          </div>
        )}
      </div>
      {report && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {steadfast && <p className="col-span-full text-sm text-muted-foreground">
            Confirm the column matches. Map the total fees, individual fee columns, or the net COD per consignment.
          </p>}
          {fields.map(({ key, label, required }) => (
            <div className="space-y-1" key={key}>
              <Label htmlFor={`ssl-native-${key}`}>{label}</Label>
              <select id={`ssl-native-${key}`} required={required} value={mapping[key] ?? ""} disabled={busy}
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                onChange={(event) => {
                  const { value } = event.target;
                  setMapping((previous) => Object.fromEntries([...Object.entries(previous).filter(([name]) => name !== key), ...(value ? [[key, value]] : [])]));
                }}>
                <option value="">{required ? "Select column" : key === "currency" ? "Use BDT"
                  : key === "payout" ? "Enter one reference for the file" : "No separate column"}</option>
                {report.headers.map((name) => <option key={name}>{name}</option>)}
              </select>
            </div>
          ))}
          {needsReference && <div className="space-y-1">
            <Label htmlFor="steadfast-payout-reference">Payout reference for this file</Label>
            <Input id="steadfast-payout-reference" value={payoutReference} maxLength={120} required disabled={busy}
              onChange={(event) => setPayoutReference(event.target.value)} />
          </div>}
          <div className="space-y-1">
            <Label htmlFor="ssl-native-last">{steadfast ? "Last consignment row (optional)" : "Last transaction row (optional)"}</Label>
            <Input id="ssl-native-last" type="number" min={Number(headerRow) + 1} value={lastRow} disabled={busy}
              onChange={(event) => setLastRow(event.target.value)} />
          </div>
          {conflictingFees && <p role="alert" className="col-span-full text-sm text-destructive">
            Choose either total courier fees or individual fee columns.
          </p>}
          {incompleteOffset && <p role="alert" className="col-span-full text-sm text-destructive">
            Map both the prior payout reference and the balance applied.
          </p>}
        </div>
      )}
      <Button type="submit" disabled={!file || busy || Boolean(report && !validMapping)}>
        {upload.isPending ? "Importing…" : inspect.isPending ? "Reading report…" : report
          ? (steadfast ? "Import payout report" : "Import settlement") : "Read columns"}
      </Button>
    </form>
  );
}

function readPayoutLinkId(value: string | null) {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return id <= 2_147_483_647 ? id : null;
}

export default function PayoutsPage({ provider = "sslcommerz" }: { provider?: PayoutProvider }) {
  const queryClient = useQueryClient();
  const payoutKey = payoutQueryKey(provider);
  const steadfast = provider === "steadfast";
  const label = steadfast ? "Steadfast COD Remittances" : "SSLCommerz Payouts";
  const [page, setPage] = useState(1);
  const [selectedLocal, setSelectedLocal] = useState<number | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = steadfast ? readPayoutLinkId(searchParams.get("payoutId")) : selectedLocal;
  const refundLineId = steadfast ? readPayoutLinkId(searchParams.get("refundLineId")) : null;
  const selectPayout = (id: number | null) => {
    if (!steadfast) {
      setSelectedLocal(id);
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete("refundLineId");
    if (id === null) next.delete("payoutId");
    else next.set("payoutId", String(id));
    setSearchParams(next, { preventScrollReset: true });
  };
  const [kind, setKind] = useState<PayoutImportKind | "native">("native");
  const [file, setFile] = useState<File | null>(null);
  const [fileInputVersion, setFileInputVersion] = useState(0);
  const payouts = useQuery({ queryKey: [...payoutKey, "list", page], queryFn: () => listPayouts(page, provider) });
  const detail = useQuery({
    queryKey: [...payoutKey, "detail", selected],
    queryFn: () => getPayout(selected!, provider),
    enabled: selected !== null,
  });
  const loadedPayoutId = detail.data?.id;
  useEffect(() => {
    if (!refundLineId || !loadedPayoutId || loadedPayoutId !== selected) return;
    const target = document.getElementById(`cod-refund-line-${refundLineId}`) ?? document.getElementById("payout-details");
    target?.scrollIntoView({ block: "start" });
    target?.focus({ preventScroll: true });
  }, [loadedPayoutId, refundLineId, selected]);
  const onImported = (result: Awaited<ReturnType<typeof importPayout>>) => {
      toast.add({
        type: "success",
        title: result.duplicate ? "File already imported" : "Payout file imported",
        ...(result.duplicate ? {} : {
          description: `${result.importedPayouts} payout records updated · ${result.unchangedPayouts} already present`,
        }),
      });
      setFile(null);
      setFileInputVersion((value) => value + 1);
      setPage(1);
      return queryClient.invalidateQueries({ queryKey: payoutKey });
  };
  const importFile = useMutation({
    mutationFn: ({ type, csv }: { type: PayoutImportKind; csv: File }) => importPayout(type, csv, provider),
    onSuccess: onImported,
    onError: (error) => showError(error, "Unable to import the file."),
  });
  const download = useMutation({
    mutationFn: (type: PayoutImportKind) => downloadPayoutTemplate(type, provider),
    onError: (error) => showError(error, "Unable to download the template."),
  });
  const rematch = useMutation({
    mutationFn: (id: number) => rematchPayout(id, provider),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: payoutKey }),
    onError: (error) => showError(error, "Unable to rematch the payout."),
  });

  return (
    <PageContainer>
      <PageHeader title={label} description={steadfast
        ? "Match delivered COD orders and courier fees against Steadfast bank deposits."
        : "Reconcile card and Bangla QR settlements against merchant bank deposits."}
        actions={steadfast && <Button variant="outline" render={<Link to={steadfastCodRefundQueuePath} />}>Open refund queue</Button>} />
      <Card>
        <CardHeader><CardTitle>Import payout evidence</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2" aria-label="Import type">
            {(["native", "settlement", "deposit"] as const).map((type) => (
              <Button key={type} type="button" size="sm" aria-pressed={kind === type}
                variant={kind === type ? "default" : "outline"} disabled={importFile.isPending}
                onClick={() => { if (type !== kind) { setKind(type); setFile(null); } }}>
                {type === "native" ? (steadfast ? "Steadfast report" : "SSLCommerz report") : type === "settlement" ? "Settlement template" : "Bank movements"}
              </Button>
            ))}
          </div>
          {kind === "native" ? <NativeSettlementImport key={fileInputVersion} provider={provider} onImported={onImported} /> : <>
          <p className="text-sm text-muted-foreground">
            {steadfast ? (kind === "settlement"
              ? "Enter gross COD and courier fees for each consignment. Use a separate row to apply a prior payout balance."
              : "Use the matching Steadfast payout reference. Enter credits as positive amounts and debits as negative amounts.")
              : kind === "settlement"
              ? "Copy settlement rows into the template. Include original references for chargebacks and recoveries."
              : "Enter one row per bank movement. Use positive amounts for credits and negative amounts for debits."}
          </p>
          <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
            event.preventDefault();
            if (file && !importFile.isPending) importFile.mutate({ type: kind, csv: file });
          }}>
            <div className="space-y-1">
              <Label htmlFor="payout-file">BDT CSV file</Label>
              <Input key={`${kind}-${fileInputVersion}`} id="payout-file" type="file" accept=".csv,text/csv"
                disabled={importFile.isPending} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
            </div>
            <Button type="submit" disabled={!file || importFile.isPending}>{importFile.isPending ? "Importing…" : "Import CSV"}</Button>
            <Button type="button" variant="outline" disabled={download.isPending} onClick={() => download.mutate(kind)}>Download template</Button>
          </form>
          </>}
        </CardContent>
      </Card>
      {payouts.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading payouts…</p>
        : payouts.isError ? <p role="alert" className="text-sm text-destructive">Unable to load payouts.</p>
        : payouts.data.rows.length === 0 ? <EmptyState title={steadfast ? "No Steadfast remittances on this page" : "No SSLCommerz payouts on this page"} />
        : (
          <div className="rounded-lg border bg-card">
            <Table>
              <TableHeader><TableRow>
                <TableHead>Payout reference</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Expected net</TableHead>
                <TableHead className="text-right">Bank net</TableHead>
                <TableHead className="text-right">Difference</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {payouts.data.rows.map((payout) => (
                  <TableRow key={payout.id} data-state={selected === payout.id ? "selected" : undefined}>
                    <TableCell>
                      <Button variant="link" className="h-auto p-0 font-mono" aria-expanded={selected === payout.id}
                        onClick={() => selectPayout(selected === payout.id ? null : payout.id)}>{payout.reference}</Button>
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={["review", "partial_deposit", "partial_debit", "awaiting_debit"].includes(payout.status) ? "warning" : payout.status === "matched" ? "success" : "neutral"}>
                        {payout.reversalStatus === "posted" ? "Reversed" : payoutLabels[payout.status]}
                      </StatusBadge>
                      {payout.reversalStatus === "approved" ? <p className="text-xs text-muted-foreground">Reversal approved</p>
                        : payout.reversalStatus === "posted" ? null : payout.completedAt !== null
                        ? <p className="text-xs text-muted-foreground">{payout.postedJournalId ? "Journal linked" : "Completed"}</p>
                        : payout.approvedAt && <p className="text-xs text-muted-foreground">Approved</p>}
                      {payout.exceptions > 0 && <p className="text-xs text-muted-foreground">{formatNumber(payout.exceptions)} entries need review</p>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{money(payout.expectedPoisha)}</TableCell>
                    <TableCell className="text-right tabular-nums">{money(payout.depositPoisha)}</TableCell>
                    <TableCell className="text-right tabular-nums">{money(payout.differencePoisha)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      {(page > 1 || payouts.data?.hasNext) && (
        <div className="flex items-center gap-3 text-sm">
          <Button size="sm" variant="outline" disabled={page === 1 || payouts.isFetching} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {formatNumber(page)}</span>
          <Button size="sm" variant="outline" disabled={!payouts.data?.hasNext || payouts.isFetching} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
      {selected !== null && (
        detail.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading settlement entries…</p>
          : detail.isError ? <p role="alert" className="text-sm text-destructive">Unable to load this payout.</p>
          : (
            <Card id="payout-details" tabIndex={-1} className="scroll-mt-4">
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle>Settlement details · {detail.data.reference}</CardTitle>
                {detail.data.settlementImportId !== null && detail.data.approvedAt === null && (
                  <Button size="sm" variant="outline" disabled={rematch.isPending} onClick={() => rematch.mutate(detail.data.id)}>Rematch entries</Button>
                )}
              </CardHeader>
              <CardContent className="space-y-4">
                <dl className="grid gap-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
                  <div><dt className="text-muted-foreground">{steadfast ? "Gross COD" : "Payments"}</dt><dd>{money(detail.data.paymentsPoisha)}</dd></div>
                  {!steadfast && <div><dt className="text-muted-foreground">Refunds deducted</dt><dd>{money(detail.data.refundsPoisha)}</dd></div>}
                  <div><dt className="text-muted-foreground">Reported fees</dt><dd>{money(detail.data.feesPoisha)}</dd></div>
                  <div><dt className="text-muted-foreground">Expected net</dt><dd>{money(detail.data.expectedPoisha)}</dd></div>
                  <div><dt className="text-muted-foreground">Bank net</dt><dd>{money(detail.data.depositPoisha)}</dd></div>
                </dl>
                {Boolean(detail.data.adjustmentDebitsPoisha || detail.data.adjustmentCreditsPoisha || detail.data.chargebacksPoisha || detail.data.recoveriesPoisha || detail.data.balanceOffsetsPoisha) && (
                  <dl className="grid gap-3 text-sm sm:grid-cols-4">
                    <div><dt className="text-muted-foreground">Adjustment deductions</dt><dd>{money(detail.data.adjustmentDebitsPoisha)}</dd></div>
                    <div><dt className="text-muted-foreground">Adjustment credits</dt><dd>{money(detail.data.adjustmentCreditsPoisha)}</dd></div>
                    <div><dt className="text-muted-foreground">Chargebacks</dt><dd>{money(detail.data.chargebacksPoisha)}</dd></div>
                    <div><dt className="text-muted-foreground">Chargeback recoveries</dt><dd>{money(detail.data.recoveriesPoisha)}</dd></div>
                    {detail.data.balanceOffsetsPoisha > 0 && <div><dt className="text-muted-foreground">Prior balances applied</dt><dd>{money(detail.data.balanceOffsetsPoisha)}</dd></div>}
                  </dl>
                )}
                {detail.data.deposits.length > 0 && (
                  <Table>
                    <TableHeader><TableRow>
                      <TableHead>Bank reference</TableHead>
                      <TableHead>Date</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Bank account</TableHead>
                      <TableHead>Journal</TableHead>
                    </TableRow></TableHeader>
                    <TableBody>{detail.data.deposits.map((deposit) => (
                      <TableRow key={deposit.id}>
                        <TableCell className="font-mono text-xs">{deposit.reference}</TableCell>
                        <TableCell>{formatDate(deposit.depositDate)}</TableCell>
                        <TableCell className="text-right tabular-nums">{money(deposit.amountPoisha)}</TableCell>
                        <TableCell>{deposit.bankAccountName ?? "—"}</TableCell>
                        <TableCell>{deposit.journal ? `${deposit.journal.entryNo} · ${deposit.journal.status === "reversed" ? "Reversed" : "Posted"}` : "—"}</TableCell>
                      </TableRow>
                    ))}</TableBody>
                  </Table>
                )}
                <PayoutApprovalActions key={detail.data.id} payout={detail.data} provider={provider} />
                {steadfast && <SteadfastCodRefunds payout={detail.data} />}
                {steadfast && <SteadfastReversalActions key={`reversal-${detail.data.id}`} payout={detail.data} />}
                {detail.data.reclassificationJournal && <p className="text-sm text-muted-foreground">
                  COD reclassification journal {detail.data.reclassificationJournal.entryNo} · {formatDate(detail.data.reclassificationJournal.entryDate)}
                </p>}
                {detail.data.lines.length ? (
                  <Table>
                    <TableHeader><TableRow>
                      <TableHead>Entry</TableHead>
                      <TableHead className="text-right">Gross</TableHead>
                      <TableHead className="text-right">Fee</TableHead>
                      <TableHead>Match</TableHead>
                    </TableRow></TableHeader>
                    <TableBody>
                      {detail.data.lines.map((line) => (
                        <TableRow key={line.id}>
                          <TableCell>
                            <p className="font-mono text-xs">{steadfast && line.kind === "balance_offset" ? line.relatedReference : line.reference}</p>
                            <p className="text-xs text-muted-foreground">{line.unexpectedCod ? "Unexpected COD" : steadfast && line.kind === "payment" ? "Consignment" : lineKinds[line.kind]}</p>
                            {line.relatedReference && !(steadfast && line.kind === "balance_offset") && (
                              <p className="text-xs text-muted-foreground">{steadfast ? "Merchant invoice" : "Original reference"} {line.relatedReference}</p>
                            )}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{money(line.grossPoisha)}</TableCell>
                          <TableCell className="text-right tabular-nums">{money(line.feePoisha)}</TableCell>
                          <TableCell>
                            {lineLabels[line.matchStatus]}
                            {line.unexpectedCod && <p className="text-xs text-muted-foreground">
                              {detail.data.reversal?.postedAt ? "Remittance reversed" : line.codRefund?.postedAt && !line.codRefundPayablePoisha
                                ? "Customer refund recorded" : "Customer Refunds Payable"}</p>}
                            {steadfast && line.unexpectedCod && detail.data.completedAt && (
                              <div className="mt-1"><SteadfastRefundFollowUp lineId={line.id} reference={line.reference} /></div>
                            )}
                            {line.saleId !== null && <p className="text-xs text-muted-foreground">Sale #{line.saleId}</p>}
                            {line.manualCollections?.map(({ paymentId, grossPoisha }) => (
                              <p key={paymentId} className="text-xs text-muted-foreground">Manual payment #{paymentId} · {money(grossPoisha)}</p>
                            ))}
                            {line.matchStatus === "amount_mismatch" && <p className="text-xs text-muted-foreground">
                              {line.kind === "chargeback" || line.kind === "chargeback_reversal" || line.kind === "balance_offset" ? "Available" : "Recorded"} {money(line.localPoisha)}
                            </p>}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : <EmptyState title="Settlement details have not been imported" />}
              </CardContent>
            </Card>
          )
      )}
    </PageContainer>
  );
}
