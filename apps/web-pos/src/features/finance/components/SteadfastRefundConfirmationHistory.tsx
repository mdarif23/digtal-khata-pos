import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatCurrency, formatDateTime } from "@/lib/format";
import {
  downloadSteadfastRefundBatchRejections, exportSteadfastRefundConfirmationHistory,
  listSteadfastRefundConfirmationHistory, listSteadfastRefundConfirmationHistoryStaff,
  steadfastCodRefundLink, steadfastRefundConfirmationHistoryKey, type RefundConfirmationHistoryBatch, type RefundConfirmationHistoryFilters,
} from "../sslcommerzPayouts.api";

const results = {
  posted: "Posted",
  rejected: "Rejected",
  duplicate: "Skipped as duplicate",
  skipped: "Skipped",
};

function ConfirmationBatch({ batch, onOpenBatch, onReimport }: {
  batch: RefundConfirmationHistoryBatch; onOpenBatch: (batchId: number) => void;
  onReimport?: ((batchId: number) => void) | undefined;
}) {
  const download = useMutation({ mutationFn: downloadSteadfastRefundBatchRejections });
  const counts = { posted: 0, rejected: 0, duplicate: 0, skipped: 0 };
  for (const { status } of batch.outcomes) counts[status]++;
  const resolved = batch.review.filter(({ resolvedByBatchId }) => resolvedByBatchId !== null).length;
  const actor = batch.actorName ?? (batch.actorUserId ? `User #${batch.actorUserId}` : "Former staff member");
  return (
    <details className="rounded-md border px-3 py-2">
      <summary className="cursor-pointer space-y-1 text-sm">
        <span className="font-medium">
          Batch #{batch.id} · {actor} · <time dateTime={batch.submittedAt}>{formatDateTime(batch.submittedAt)}</time>
        </span>
        <span className="block text-muted-foreground">
          {counts.posted} posted · {counts.rejected} rejected · {counts.duplicate} duplicate{counts.skipped > 0 && ` · ${counts.skipped} skipped`}
        </span>
        {batch.review.length > 0 && <span className="block text-muted-foreground">
          {resolved} resolved · {batch.review.length - resolved} still need review
        </span>}
      </summary>
      {batch.sourceBatchId !== null && <Button className="mt-2" size="sm" variant="outline"
        onClick={() => onOpenBatch(batch.sourceBatchId!)}>
        Original batch #{batch.sourceBatchId}
      </Button>}
      {batch.hasRejectedRows && <div className="mt-2 space-y-1">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={download.isPending} onClick={() => download.mutate(batch.id)}>
            {download.isPending ? "Downloading…" : "Download rejected rows CSV"}
          </Button>
          {onReimport && <Button size="sm" variant="outline" onClick={() => onReimport(batch.sourceBatchId ?? batch.id)}>
            Import corrected CSV
          </Button>}
        </div>
        <p className="text-xs text-muted-foreground">Correct the rejected rows and fill in each bank transfer reference before re-importing.</p>
        {download.isError && <p role="alert" className="text-sm text-destructive">Unable to download rejected rows.</p>}
      </div>}
      <ul className="mt-2 divide-y border-t text-sm">
        {batch.outcomes.map((outcome) => (
          <li key={outcome.row} className="space-y-1 py-2">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-medium">Record {outcome.row} · Consignment {outcome.consignment}</span>
              <StatusBadge tone={outcome.status === "rejected" || outcome.status === "duplicate" ? "warning" : "neutral"}>
                {results[outcome.status]}
              </StatusBadge>
            </div>
            <p className="text-muted-foreground">Refund #{outcome.refundId} · {formatCurrency(outcome.amountPoisha / 100)}</p>
            {outcome.status === "posted" ? (
              <Link className="underline underline-offset-2" to={steadfastCodRefundLink(outcome.payoutId, outcome.lineId)}>
                View refund · Journal #{outcome.journalId}
              </Link>
            ) : <p className="text-muted-foreground">{outcome.message}</p>}
            {outcome.status === "rejected" && <RejectionReview
              batchId={batch.review.find(({ row }) => row === outcome.row)?.resolvedByBatchId ?? null}
              onOpenBatch={onOpenBatch} />}
          </li>
        ))}
      </ul>
    </details>
  );
}

function RejectionReview({ batchId, onOpenBatch }: { batchId: number | null; onOpenBatch: (batchId: number) => void }) {
  return batchId === null ? <StatusBadge tone="warning">Needs review</StatusBadge>
    : <Button size="sm" variant="outline" onClick={() => onOpenBatch(batchId)}>Resolved in batch #{batchId}</Button>;
}

export function SteadfastRefundConfirmationHistory({ onClose, onReimport }: {
  onClose: () => void; onReimport?: ((batchId: number) => void) | undefined;
}) {
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<RefundConfirmationHistoryFilters>({});
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const invalidDates = !!filters.from && !!filters.to && filters.from > filters.to;
  const needsReview = filters.outcome === "needs_review";
  const history = useQuery({
    queryKey: [...steadfastRefundConfirmationHistoryKey, businessId, userId, page, filters],
    queryFn: () => listSteadfastRefundConfirmationHistory(page, filters),
    enabled: !invalidDates,
  });
  const staff = useQuery({
    queryKey: [...steadfastRefundConfirmationHistoryKey, businessId, userId, "staff"],
    queryFn: listSteadfastRefundConfirmationHistoryStaff,
    select: (rows) => rows.map(({ id, name }) => ({
      value: id === null ? "former" : String(id),
      label: id === null ? "Former staff" : name ?? `User #${id}`,
    })).sort((a, b) => a.label.localeCompare(b.label)),
  });
  const exportCsv = useMutation({ mutationFn: exportSteadfastRefundConfirmationHistory });

  function update<K extends keyof RefundConfirmationHistoryFilters>(key: K, value: RefundConfirmationHistoryFilters[K]) {
    setFilters((current) => {
      const next = { ...current };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
    setPage(1);
    exportCsv.reset();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Bank confirmation import history</DialogTitle>
          <DialogDescription>Review posted refunds, rejections, and skipped duplicates for each submitted CSV.</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="space-y-1">
            <Label htmlFor="refund-history-from">From date</Label>
            <Input id="refund-history-from" type="date" value={filters.from ?? ""} onChange={(e) => update("from", e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="refund-history-to">To date</Label>
            <Input id="refund-history-to" type="date" value={filters.to ?? ""} onChange={(e) => update("to", e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label id="refund-history-staff">Staff</Label>
            <Select value={filters.actor ?? "all"} onValueChange={(value) => update("actor", value === "all" ? undefined : value ?? undefined)}>
              <SelectTrigger aria-labelledby="refund-history-staff" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All staff</SelectItem>
                {staff.data?.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label id="refund-history-outcome">Outcome</Label>
            <Select value={filters.outcome ?? "all"} onValueChange={(value) =>
              update("outcome", value === "posted" || value === "rejected" || value === "duplicate" || value === "skipped"
                || value === "needs_review" ? value : undefined)}>
              <SelectTrigger aria-labelledby="refund-history-outcome" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All outcomes</SelectItem>
                <SelectItem value="needs_review">Needs Review</SelectItem>
                {Object.entries(results).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={invalidDates || !history.isSuccess || exportCsv.isPending}
            onClick={() => exportCsv.mutate(filters)}>
            {exportCsv.isPending ? "Exporting…" : needsReview ? "Export unresolved rows CSV" : "Export CSV"}
          </Button>
          {filters.batchId && <span className="text-xs text-muted-foreground">Showing batch #{filters.batchId}</span>}
          {Object.keys(filters).length > 0 && <Button size="sm" variant="ghost" onClick={() => {
            setFilters({});
            setPage(1);
            exportCsv.reset();
          }}>Clear filters</Button>}
          <span className="text-xs text-muted-foreground">Dates use the business time zone.</span>
        </div>
        {filters.outcome && <p className="text-xs text-muted-foreground">
          {needsReview ? "Showing unresolved rejected rows. The export includes matches across all pages."
            : "Only rows with the selected outcome are shown and exported."}
        </p>}
        {staff.isError && <Button size="sm" variant="outline" onClick={() => void staff.refetch()}>Retry loading staff</Button>}
        {exportCsv.isError && <p role="alert" className="text-sm text-destructive">Unable to export import history.</p>}
        {invalidDates ? <p role="alert" className="text-sm text-destructive">Start date must be on or before end date.</p>
          : history.isPending ? <p role="status" className="text-sm">Loading import history…</p>
          : history.isError ? <div className="flex items-center gap-2 text-sm">
            <p role="alert">Unable to load import history.</p>
            <Button size="sm" variant="outline" onClick={() => void history.refetch()}>Retry</Button>
          </div> : <>
            {history.data.rows.length ? history.data.rows.map((batch) => <ConfirmationBatch key={batch.id} batch={batch}
              onOpenBatch={(batchId) => {
                setFilters({ batchId });
                setPage(1);
                exportCsv.reset();
              }}
              onReimport={onReimport} />)
              : <p className="text-sm text-muted-foreground">
                {needsReview ? "No unresolved rejected rows match these filters." : "No bank confirmation batches on this page."}
              </p>}
            {(page > 1 || history.data.hasNext) && <div className="flex items-center gap-2 text-sm">
              <Button size="sm" variant="outline" disabled={page === 1 || history.isFetching} onClick={() => setPage(page - 1)}>Previous</Button>
              <span>Page {page}</span>
              <Button size="sm" variant="outline" disabled={!history.data.hasNext || history.isFetching} onClick={() => setPage(page + 1)}>Next</Button>
            </div>}
          </>}
      </DialogContent>
    </Dialog>
  );
}
