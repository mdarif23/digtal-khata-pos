import { useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { EmptyState } from "@/components/common/EmptyState";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { formatCurrency, formatDate, formatDateTime, formatNumber } from "@/lib/format";
import { usePermissions } from "@/hooks/usePermissions";
import {
  downloadPayoutTemplate, getSslcommerzPayout, getSslcommerzPostingAccounts, importSslcommerzPayout,
  listSslcommerzPayouts, postSslcommerzPayout, rematchSslcommerzPayout, setSslcommerzPayoutApproval,
  type PayoutImportKind, type PayoutLineStatus, type PayoutStatus, type SslcommerzPayoutDetail,
} from "../sslcommerzPayouts.api";

const payoutKey = ["finance", "sslcommerz-payouts"] as const;
const payoutLabels: Record<PayoutStatus, string> = {
  awaiting_settlement: "Awaiting settlement",
  awaiting_deposit: "Awaiting deposit",
  review: "Needs review",
  matched: "Matched",
  zero_net: "Zero net",
};
const lineLabels: Record<PayoutLineStatus, string> = {
  matched: "Matched",
  reported_fee: "Reported fee",
  missing: "No local match",
  amount_mismatch: "Amount differs",
  ambiguous: "Multiple local matches",
  duplicate: "Already matched",
};
const money = (poisha: number | null) => poisha === null ? "—" : formatCurrency(poisha / 100);

function showError(error: unknown, fallback: string) {
  const message = isAxiosError<{ message?: string }>(error) ? error.response?.data?.message
    : error instanceof Error ? error.message : undefined;
  toast.add({ type: "error", title: message || fallback });
}

function PayoutApprovalActions({ payout }: { payout: SslcommerzPayoutDetail }) {
  const queryClient = useQueryClient();
  const { hasPermission } = usePermissions();
  const canPost = hasPermission("finance.journal.post");
  const [bankAccountId, setBankAccountId] = useState<string | null>(null);
  const accounts = useQuery({
    queryKey: [...payoutKey, "bank-accounts"],
    queryFn: getSslcommerzPostingAccounts,
    enabled: canPost && payout.approvedAt !== null && payout.postedJournalId === null,
  });
  const refresh = (result: SslcommerzPayoutDetail) => {
    queryClient.setQueryData([...payoutKey, "detail", result.id], result);
    return queryClient.invalidateQueries({ queryKey: [...payoutKey, "list"] });
  };
  const approval = useMutation({
    mutationFn: (approved: boolean) => setSslcommerzPayoutApproval(payout.id, approved),
    onSuccess: (result) => {
      toast.add({ type: "success", title: result.approvedAt ? "Payout approved" : "Payout approval reopened" });
      return refresh(result);
    },
    onError: (error) => showError(error, "Unable to change payout approval."),
  });
  const post = useMutation({
    mutationFn: (accountId: number) => postSslcommerzPayout(payout.id, accountId),
    onSuccess: (result) => {
      toast.add({ type: "success", title: "Payout journal recorded" });
      return refresh(result);
    },
    onError: (error) => showError(error, "Unable to post the payout."),
  });

  if (payout.journal) {
    return (
      <p className="rounded-md border px-3 py-2 text-sm">
        Journal <strong>{payout.journal.entryNo}</strong> · {payout.journal.status === "reversed" ? "Reversed" : "Posted"}
        {payout.bankAccountName && ` · ${payout.bankAccountName}`}
        {payout.journal.postedAt && ` · ${formatDateTime(payout.journal.postedAt)}`}
      </p>
    );
  }
  if (!payout.approvedAt) {
    return payout.status === "matched"
      ? <Button type="button" onClick={() => approval.mutate(true)} disabled={approval.isPending}>Approve payout</Button>
      : null;
  }
  return (
    <section className="space-y-3 rounded-md border px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm">Approved {formatDateTime(payout.approvedAt)}</p>
        <Button type="button" size="sm" variant="outline" disabled={approval.isPending || post.isPending}
          onClick={() => approval.mutate(false)}>Reopen approval</Button>
      </div>
      {canPost && (
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (bankAccountId && !post.isPending && !approval.isPending) post.mutate(Number(bankAccountId));
        }}>
          <div className="space-y-1">
            <Label htmlFor="payout-bank-account">Deposit bank account</Label>
            <Select value={bankAccountId} onValueChange={setBankAccountId}>
              <SelectTrigger id="payout-bank-account" className="min-w-52">
                <SelectValue placeholder="Select a BDT bank account" />
              </SelectTrigger>
              <SelectContent>
                {accounts.data?.map((account) => (
                  <SelectItem key={account.id} value={String(account.id)}>{account.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button type="submit" disabled={!bankAccountId || post.isPending || approval.isPending}>Post payout</Button>
          {accounts.isError && <p role="alert" className="text-sm text-destructive">Unable to load bank accounts.</p>}
          {accounts.data?.length === 0 && <p className="text-sm text-muted-foreground">Add an active BDT bank account in Finance to post.</p>}
        </form>
      )}
    </section>
  );
}

export default function SslcommerzPayoutsPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<number | null>(null);
  const [kind, setKind] = useState<PayoutImportKind>("settlement");
  const [file, setFile] = useState<File | null>(null);
  const [fileInputVersion, setFileInputVersion] = useState(0);
  const payouts = useQuery({ queryKey: [...payoutKey, "list", page], queryFn: () => listSslcommerzPayouts(page) });
  const detail = useQuery({
    queryKey: [...payoutKey, "detail", selected],
    queryFn: () => getSslcommerzPayout(selected!),
    enabled: selected !== null,
  });
  const importFile = useMutation({
    mutationFn: ({ type, csv }: { type: PayoutImportKind; csv: File }) => importSslcommerzPayout(type, csv),
    onSuccess: (result) => {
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
    },
    onError: (error) => showError(error, "Unable to import the file."),
  });
  const download = useMutation({
    mutationFn: downloadPayoutTemplate,
    onError: (error) => showError(error, "Unable to download the template."),
  });
  const rematch = useMutation({
    mutationFn: rematchSslcommerzPayout,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: payoutKey }),
    onError: (error) => showError(error, "Unable to rematch the payout."),
  });

  return (
    <PageContainer>
      <PageHeader title="SSLCommerz Payouts" description="Reconcile card and Bangla QR settlements against merchant bank deposits." />
      <Card>
        <CardHeader><CardTitle>Import payout evidence</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2" aria-label="Import type">
            {(["settlement", "deposit"] as const).map((type) => (
              <Button key={type} type="button" size="sm" aria-pressed={kind === type}
                variant={kind === type ? "default" : "outline"} disabled={importFile.isPending}
                onClick={() => { if (type !== kind) { setKind(type); setFile(null); } }}>
                {type === "settlement" ? "Settlement details" : "Merchant deposits"}
              </Button>
            ))}
          </div>
          <p className="text-sm text-muted-foreground">
            {kind === "settlement"
              ? "Copy payment, refund, and fee rows from the settlement report into the template. Include all rows for each payout."
              : "Copy bank deposits into the template. Use the corresponding SSLCommerz payout reference to link each deposit."}
          </p>
          <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
            event.preventDefault();
            if (file && !importFile.isPending) importFile.mutate({ type: kind, csv: file });
          }}>
            <div className="space-y-1">
              <Label htmlFor="sslcommerz-payout-file">BDT CSV file</Label>
              <Input key={`${kind}-${fileInputVersion}`} id="sslcommerz-payout-file" type="file" accept=".csv,text/csv"
                disabled={importFile.isPending} onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
            </div>
            <Button type="submit" disabled={!file || importFile.isPending}>{importFile.isPending ? "Importing…" : "Import CSV"}</Button>
            <Button type="button" variant="outline" disabled={download.isPending} onClick={() => download.mutate(kind)}>Download template</Button>
          </form>
        </CardContent>
      </Card>
      {payouts.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading payouts…</p>
        : payouts.isError ? <p role="alert" className="text-sm text-destructive">Unable to load SSLCommerz payouts.</p>
        : payouts.data.rows.length === 0 ? <EmptyState title="No SSLCommerz payouts on this page" />
        : (
          <div className="rounded-lg border bg-card">
            <Table>
              <TableHeader><TableRow>
                <TableHead>Payout reference</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Expected deposit</TableHead>
                <TableHead className="text-right">Bank deposit</TableHead>
                <TableHead className="text-right">Difference</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {payouts.data.rows.map((payout) => (
                  <TableRow key={payout.id} data-state={selected === payout.id ? "selected" : undefined}>
                    <TableCell>
                      <Button variant="link" className="h-auto p-0 font-mono" aria-expanded={selected === payout.id}
                        onClick={() => setSelected(selected === payout.id ? null : payout.id)}>{payout.reference}</Button>
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={payout.status === "review" ? "warning" : payout.status === "matched" ? "success" : "neutral"}>
                        {payoutLabels[payout.status]}
                      </StatusBadge>
                      {payout.postedJournalId !== null
                        ? <p className="text-xs text-muted-foreground">Journal linked</p>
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
            <Card>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle>Settlement details · {detail.data.reference}</CardTitle>
                {detail.data.settlementImportId !== null && detail.data.approvedAt === null && (
                  <Button size="sm" variant="outline" disabled={rematch.isPending} onClick={() => rematch.mutate(detail.data.id)}>Rematch entries</Button>
                )}
              </CardHeader>
              <CardContent className="space-y-4">
                <dl className="grid gap-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
                  <div><dt className="text-muted-foreground">Payments</dt><dd>{money(detail.data.paymentsPoisha)}</dd></div>
                  <div><dt className="text-muted-foreground">Refunds deducted</dt><dd>{money(detail.data.refundsPoisha)}</dd></div>
                  <div><dt className="text-muted-foreground">Reported fees</dt><dd>{money(detail.data.feesPoisha)}</dd></div>
                  <div><dt className="text-muted-foreground">Expected deposit</dt><dd>{money(detail.data.expectedPoisha)}</dd></div>
                  <div><dt className="text-muted-foreground">Bank deposit</dt><dd>{money(detail.data.depositPoisha)}</dd></div>
                </dl>
                {detail.data.depositReference && (
                  <p className="text-sm text-muted-foreground">
                    Bank reference {detail.data.depositReference} · {formatDate(detail.data.depositDate)}
                    {detail.data.differencePoisha !== null && ` · Deposit minus expected: ${money(detail.data.differencePoisha)}`}
                  </p>
                )}
                <PayoutApprovalActions key={detail.data.id} payout={detail.data} />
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
                          <TableCell><p className="font-mono text-xs">{line.reference}</p><p className="capitalize text-xs text-muted-foreground">{line.kind}</p></TableCell>
                          <TableCell className="text-right tabular-nums">{money(line.grossPoisha)}</TableCell>
                          <TableCell className="text-right tabular-nums">{money(line.feePoisha)}</TableCell>
                          <TableCell>
                            {lineLabels[line.matchStatus]}
                            {line.saleId !== null && <p className="text-xs text-muted-foreground">Sale #{line.saleId}</p>}
                            {line.matchStatus === "amount_mismatch" && <p className="text-xs text-muted-foreground">Recorded {money(line.localPoisha)}</p>}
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
