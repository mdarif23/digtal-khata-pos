import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDate, formatDateTime, formatNumber } from "@/lib/format";
import { SteadfastRefundFollowUp } from "../components/SteadfastRefundFollowUp";
import { SteadfastRefundConfirmationHistory } from "../components/SteadfastRefundConfirmationHistory";
import { SteadfastRefundConfirmationImport } from "../components/SteadfastRefundConfirmationImport";
import { SteadfastRefundPaymentDialog } from "../components/SteadfastRefundPaymentDialog";
import { bulkRefundLabels, canIncludeRefund, SteadfastBulkRefundDialog } from "../components/SteadfastBulkRefundDialog";
import {
  exportSteadfastCodRefundQueue, listSteadfastCodRefundQueue, steadfastCodRefundLink, steadfastCodRefundQueueKey,
  mySteadfastCodRefundQueuePath, steadfastCodRefundQueuePath,
  type BulkCodRefundAction, type CodRefundFollowUpWindow, type CodRefundQueueFilters, type CodRefundQueueRow, type CodRefundQueueStatus,
} from "../sslcommerzPayouts.api";

const statuses: Record<CodRefundQueueStatus, string> = {
  needs_approval: "Needs approval",
  approved: "Approved",
  in_progress: "In progress",
  payout_reversal_approved: "Remittance reversal approved",
};
const money = (poisha: number) => formatCurrency(poisha / 100);

export default function SteadfastCodRefundQueuePage({ mine = false }: { mine?: boolean }) {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<CodRefundQueueStatus | "all">("all");
  const [minAge, setMinAge] = useState("0");
  const [followUp, setFollowUp] = useState<CodRefundFollowUpWindow | "all">("all");
  const [payment, setPayment] = useState<{ payoutId: number; lineId: number; consignment: string } | null>(null);
  const [bulkAction, setBulkAction] = useState<BulkCodRefundAction>("approval");
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [batch, setBatch] = useState<{ action: BulkCodRefundAction; rows: CodRefundQueueRow[] } | null>(null);
  const [importConfirmations, setImportConfirmations] = useState<number | true | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const { hasPermission } = usePermissions();
  const canManage = hasPermission("finance.reconcile.manage");
  const canPost = hasPermission("finance.journal.post");
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const filters: CodRefundQueueFilters = {
    ...(status === "all" ? {} : { status }),
    ...(minAge === "0" ? {} : { minAgeDays: Number(minAge) }),
    ...(followUp !== "all" ? { followUp } : {}),
  };
  const isFiltered = status !== "all" || minAge !== "0" || followUp !== "all";
  const queue = useQuery({
    queryKey: [...steadfastCodRefundQueueKey, businessId, userId, mine, page, filters],
    queryFn: () => listSteadfastCodRefundQueue(page, filters, mine),
  });
  const exportCsv = useMutation({
    mutationFn: ({ asOfDate, ...activeFilters }: CodRefundQueueFilters & { asOfDate: string }) =>
      exportSteadfastCodRefundQueue(activeFilters, asOfDate, mine),
    onError: () => toast.add({ type: "error", title: "Unable to export outstanding refunds" }),
  });
  const showBulk = canManage && !mine && followUp === "completed";
  const eligibleRows = showBulk && (bulkAction === "approval" || canPost)
    ? (queue.data?.rows ?? []).filter((row) => canIncludeRefund(row, bulkAction, userId)) : [];
  const selectedRows = eligibleRows.filter(({ lineId }) => selected.has(lineId));
  const allSelected = eligibleRows.length > 0 && selectedRows.length === eligibleRows.length;
  const goToPage = (nextPage: number) => { setPage(nextPage); setSelected(new Set()); };

  return (
    <PageContainer>
      <PageHeader title={mine ? "My Follow-ups" : "Steadfast COD Refund Queue"} actions={canManage && <>
        <Button variant="outline" nativeButton={false} render={<Link to="/finance/steadfast-payouts" />}>View remittances</Button>
        {!mine && <Button variant="outline" onClick={() => setShowHistory(true)}>Bank confirmation import history</Button>}
        <Button variant="outline" disabled={exportCsv.isPending || !queue.data?.count} onClick={() => {
          if (queue.data) exportCsv.mutate({ ...filters, asOfDate: queue.data.asOfDate });
        }}>{exportCsv.isPending ? "Exporting…" : "Export CSV"}</Button>
      </>} />
      {canManage && !mine && showHistory && <SteadfastRefundConfirmationHistory
        onClose={() => setShowHistory(false)}
        onReimport={canPost ? (batchId) => {
          setShowHistory(false);
          setFollowUp("completed");
          goToPage(1);
          setImportConfirmations(batchId);
        } : undefined} />}
      {canManage && <nav className="flex flex-wrap gap-2" aria-label="Refund queue views">
        <Button size="sm" variant={mine ? "outline" : "default"} nativeButton={false} render={<Link to={steadfastCodRefundQueuePath} />}
          aria-current={mine ? undefined : "page"}>All refunds</Button>
        <Button size="sm" variant={mine ? "default" : "outline"} nativeButton={false} render={<Link to={mySteadfastCodRefundQueuePath} />}
          aria-current={mine ? "page" : undefined}>My Follow-ups</Button>
      </nav>}
      <div className="flex flex-wrap items-end gap-3">
        {(mine || canManage) && <Select value={followUp} onValueChange={(value) => {
          setFollowUp((value ?? "all") as CodRefundFollowUpWindow | "all");
          goToPage(1);
        }}>
          <SelectTrigger aria-label="Follow-up filter" className="min-w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{mine ? "All assigned" : "All follow-ups"}</SelectItem>
            {mine && <SelectItem value="due_today">Due today</SelectItem>}
            {mine && <SelectItem value="overdue">Overdue</SelectItem>}
            {canManage && <SelectItem value="completed">Completed, awaiting payment</SelectItem>}
          </SelectContent>
        </Select>}
        <Select value={status} onValueChange={(value) => {
          setStatus((value ?? "all") as CodRefundQueueStatus | "all");
          goToPage(1);
        }}>
          <SelectTrigger aria-label="Refund status" className="min-w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {Object.entries(statuses).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={minAge} onValueChange={(value) => { setMinAge(value ?? "0"); goToPage(1); }}>
          <SelectTrigger aria-label="Minimum outstanding age" className="min-w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="0">All ages</SelectItem>
            {[7, 14, 30, 60, 90].map((age) => <SelectItem key={age} value={String(age)}>{age}+ days</SelectItem>)}
          </SelectContent>
        </Select>
        {isFiltered && <Button variant="ghost" onClick={() => { setStatus("all"); setMinAge("0"); setFollowUp("all"); goToPage(1); }}>Clear filters</Button>}
        {showBulk && canPost && <Button variant="outline" onClick={() => setImportConfirmations(true)}>Import bank confirmations</Button>}
      </div>
      {queue.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading outstanding refunds…</p>
        : queue.isError ? <div className="flex items-center gap-3 text-sm">
          <p role="alert" className="text-destructive">Unable to load outstanding refunds.</p>
          <Button size="sm" variant="outline" onClick={() => void queue.refetch()}>Retry</Button>
        </div> : <>
          <dl className="flex flex-wrap gap-8 rounded-lg border bg-card p-4">
            <div><dt className="text-sm text-muted-foreground">{isFiltered ? "Filtered refunds payable" : "Total refunds payable"}</dt>
              <dd className="text-lg font-semibold tabular-nums">{money(queue.data.payablePoisha)}</dd></div>
            <div><dt className="text-sm text-muted-foreground">{isFiltered ? "Matching consignments" : "Outstanding consignments"}</dt>
              <dd className="text-lg font-semibold tabular-nums">{formatNumber(queue.data.count)}</dd></div>
          </dl>
          {showBulk && queue.data.rows.length > 0 && <div className="flex flex-wrap items-center gap-3">
            <Select value={bulkAction} onValueChange={(value) => {
              if (value === "approval" || (canPost && (value === "claim" || value === "post"))) {
                setBulkAction(value);
                setSelected(new Set());
              }
            }}>
              <SelectTrigger aria-label="Bulk refund action" className="min-w-44"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="approval">Approve refunds</SelectItem>
                {canPost && <SelectItem value="claim">Claim refunds</SelectItem>}
                {canPost && <SelectItem value="post">Post refund payments</SelectItem>}
              </SelectContent>
            </Select>
            <Button size="sm" disabled={!selectedRows.length || queue.isFetching}
              onClick={() => setBatch({ action: bulkAction, rows: selectedRows })}>
              {bulkRefundLabels[bulkAction]} ({selectedRows.length})
            </Button>
          </div>}
          {!queue.data.rows.length ? <EmptyState title={queue.data.count > 0 ? "No refunds on this page"
            : followUp === "completed" ? "No completed follow-ups match these filters"
            : isFiltered ? "No refunds match these filters" : mine ? "No outstanding refunds assigned to you" : "No outstanding Steadfast COD refunds"} /> : (
            <div className="rounded-lg border bg-card">
              <Table>
                <TableHeader><TableRow>
                  {showBulk && <TableHead>
                    <input type="checkbox" aria-label="Select all eligible refunds on this page"
                      checked={allSelected} disabled={!eligibleRows.length} onChange={(event) =>
                        setSelected(event.target.checked ? new Set(eligibleRows.map(({ lineId }) => lineId)) : new Set())} />
                  </TableHead>}
                  <TableHead>Order</TableHead>
                  <TableHead>Remittance</TableHead>
                  <TableHead>Age</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Follow-up</TableHead>
                  <TableHead className="text-right">Payable</TableHead>
                  {(canManage || mine) && <TableHead><span className="sr-only">Action</span></TableHead>}
                </TableRow></TableHeader>
                <TableBody>{queue.data.rows.map((row) => (
                  <TableRow key={row.lineId}>
                    {showBulk && <TableCell>
                      <input type="checkbox" aria-label={`Select refund for consignment ${row.consignment}`}
                        checked={selectedRows.some(({ lineId }) => lineId === row.lineId)}
                        disabled={!eligibleRows.some(({ lineId }) => lineId === row.lineId)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setSelected((current) => {
                            const next = new Set(current);
                            if (checked) next.add(row.lineId);
                            else next.delete(row.lineId);
                            return next;
                          });
                        }} />
                    </TableCell>}
                    <TableCell>
                      {hasPermission("orders.view") ? <Link className="underline underline-offset-2" to={`/online-orders/${row.saleId}`}>Sale #{row.saleId}</Link>
                        : `Sale #${row.saleId}`}
                      <p className="text-xs text-muted-foreground">Consignment {row.consignment}{row.invoice && ` · Invoice ${row.invoice}`}</p>
                    </TableCell>
                    <TableCell>{row.payoutReference}<p className="text-xs text-muted-foreground">{formatDate(row.payoutPostedAt)}</p></TableCell>
                    <TableCell className="tabular-nums">
                      {formatNumber(row.ageDays)} {row.ageDays === 1 ? "day" : "days"}
                      <p className="text-xs text-muted-foreground">Since {formatDate(`${row.outstandingSince}T00:00:00`)}</p>
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={row.status === "needs_approval" || row.status === "payout_reversal_approved" ? "warning" : "neutral"}>
                        {statuses[row.status]}
                      </StatusBadge>
                      {row.approvedPoisha !== null && <p className="text-xs text-muted-foreground">
                        {money(row.approvedPoisha)} approved · {row.method === "bank" ? "Bank transfer" : "Cash"}
                      </p>}
                    </TableCell>
                    <TableCell>
                      {row.assigneeName ?? "Unassigned"}
                      {row.nextFollowUpDate ? <p className={row.nextFollowUpDate < queue.data.asOfDate ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                        {row.nextFollowUpDate < queue.data.asOfDate ? "Overdue · " : row.nextFollowUpDate === queue.data.asOfDate ? "Due today · " : ""}
                        {formatDate(`${row.nextFollowUpDate}T00:00:00`)}
                      </p> : row.followUpCompletedAt ? <p className="text-xs text-muted-foreground">
                        Completed by {row.followUpCompletedBy ?? "unknown staff"} · {formatDateTime(row.followUpCompletedAt)}
                      </p>
                        : mine && <p className="text-xs text-muted-foreground">No date scheduled</p>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(row.payablePoisha)}
                      {row.restoredByReversal && <p className="text-xs text-muted-foreground">Restored by reversal</p>}
                    </TableCell>
                    {(canManage || mine) && <TableCell className="text-right">
                      <div className="flex flex-wrap justify-end gap-2">
                        <SteadfastRefundFollowUp lineId={row.lineId} reference={row.consignment} assignedOnly={mine} />
                        {canManage && (followUp === "completed" && row.status !== "payout_reversal_approved"
                          ? <Button size="sm" onClick={() => setPayment({ payoutId: row.payoutId, lineId: row.lineId, consignment: row.consignment })}>Process refund</Button>
                          : <Button size="sm" variant="outline" nativeButton={false} render={<Link to={steadfastCodRefundLink(row.payoutId, row.lineId)} />}>
                            {row.status === "payout_reversal_approved" ? "Review remittance" : "Open refund"}
                          </Button>)}
                      </div>
                    </TableCell>}
                  </TableRow>
                ))}</TableBody>
              </Table>
            </div>
          )}
          {(page > 1 || queue.data.hasNext) && <div className="flex items-center gap-3 text-sm">
            <Button size="sm" variant="outline" disabled={page === 1 || queue.isFetching} onClick={() => goToPage(page - 1)}>Previous</Button>
            <span>Page {formatNumber(page)}</span>
            <Button size="sm" variant="outline" disabled={!queue.data.hasNext || queue.isFetching} onClick={() => goToPage(page + 1)}>Next</Button>
          </div>}
        </>}
      {canManage && payment && <SteadfastRefundPaymentDialog {...payment} onClose={() => setPayment(null)} />}
      {showBulk && canPost && importConfirmations && <SteadfastRefundConfirmationImport
        templateRows={(queue.data?.rows ?? []).filter((row) => row.method === "bank" && canIncludeRefund(row, "post", userId))}
        sourceBatchId={importConfirmations === true ? undefined : importConfirmations}
        onClose={() => setImportConfirmations(null)} />}
      {showBulk && batch && (batch.action === "approval" || canPost) && <SteadfastBulkRefundDialog {...batch} onClose={() => {
        setBatch(null);
        setSelected(new Set());
      }} />}
    </PageContainer>
  );
}
