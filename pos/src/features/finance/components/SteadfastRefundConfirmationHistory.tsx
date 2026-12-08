import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatCurrency, formatDateTime } from "@/lib/format";
import {
  listSteadfastRefundConfirmationHistory, steadfastCodRefundLink, steadfastRefundConfirmationHistoryKey,
  type RefundConfirmationHistoryBatch,
} from "../sslcommerzPayouts.api";

const results = {
  posted: "Posted",
  rejected: "Rejected",
  duplicate: "Skipped as duplicate",
  skipped: "Skipped",
};

function ConfirmationBatch({ batch }: { batch: RefundConfirmationHistoryBatch }) {
  const counts = { posted: 0, rejected: 0, duplicate: 0, skipped: 0 };
  for (const { status } of batch.outcomes) counts[status]++;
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
      </summary>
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
          </li>
        ))}
      </ul>
    </details>
  );
}

export function SteadfastRefundConfirmationHistory({ onClose }: { onClose: () => void }) {
  const [page, setPage] = useState(1);
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const history = useQuery({
    queryKey: [...steadfastRefundConfirmationHistoryKey, businessId, userId, page],
    queryFn: () => listSteadfastRefundConfirmationHistory(page),
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Bank confirmation import history</DialogTitle>
          <DialogDescription>Review posted refunds, rejections, and skipped duplicates for each submitted CSV.</DialogDescription>
        </DialogHeader>
        {history.isPending ? <p role="status" className="text-sm">Loading import history…</p>
          : history.isError ? <div className="flex items-center gap-2 text-sm">
            <p role="alert">Unable to load import history.</p>
            <Button size="sm" variant="outline" onClick={() => void history.refetch()}>Retry</Button>
          </div> : <>
            {history.data.rows.length ? history.data.rows.map((batch) => <ConfirmationBatch key={batch.id} batch={batch} />)
              : <p className="text-sm text-muted-foreground">No bank confirmation batches on this page.</p>}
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
