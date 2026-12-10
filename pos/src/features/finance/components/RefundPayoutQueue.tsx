import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getActiveBusinessId } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { getOpenRefundPayouts } from "../cardCheckoutReview.api";

const labels = {
  pending: "Awaiting submission",
  submitting: "Sending to provider",
  submitted: "Awaiting provider confirmation",
  needs_review: "Check provider records",
};

export function RefundPayoutQueue() {
  const [page, setPage] = useState(1);
  const queue = useQuery({
    queryKey: ["finance", "refund-payouts", getActiveBusinessId(), page],
    queryFn: () => getOpenRefundPayouts(page),
  });
  return (
    <section className="space-y-3" aria-labelledby="open-refund-payouts">
      <div className="flex items-center justify-between gap-3">
        <h2 id="open-refund-payouts" className="text-lg font-semibold">Open refund payouts</h2>
        <Button type="button" variant="outline" disabled={queue.isFetching} onClick={() => void queue.refetch()}>
          Refresh payouts
        </Button>
      </div>
      {queue.isPending ? <p role="status">Loading refund payouts…</p>
        : queue.isError ? <p role="alert">Unable to load refund payouts.</p>
        : queue.data.rows.length === 0 ? <p className="text-sm text-muted-foreground">No open refund payouts on this page.</p>
        : (
          <div className="overflow-hidden rounded-lg border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Refund</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {queue.data.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>#{row.refundId}{row.saleId && <p className="text-xs text-muted-foreground">Sale #{row.saleId}</p>}</TableCell>
                    <TableCell>{row.provider ?? "—"}{row.providerRefundId && <p className="font-mono text-xs">{row.providerRefundId}</p>}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(row.amount)}</TableCell>
                    <TableCell>{labels[row.status]}</TableCell>
                    <TableCell>{formatDateTime(row.updatedAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      {(page > 1 || queue.data?.hasNext) && (
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <Button type="button" variant="outline" disabled={!queue.data?.hasNext} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
    </section>
  );
}
