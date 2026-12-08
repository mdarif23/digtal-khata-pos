import { useState } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDate, formatNumber } from "@/lib/format";
import { listSteadfastCodRefundQueue, steadfastCodRefundLink, steadfastCodRefundQueueKey } from "../sslcommerzPayouts.api";

const statuses = {
  needs_approval: "Needs approval",
  approved: "Approved",
  in_progress: "In progress",
  payout_reversal_approved: "Remittance reversal approved",
};
const money = (poisha: number) => formatCurrency(poisha / 100);

export default function SteadfastCodRefundQueuePage() {
  const [page, setPage] = useState(1);
  const { hasPermission } = usePermissions();
  const queue = useQuery({
    queryKey: [...steadfastCodRefundQueueKey, page],
    queryFn: () => listSteadfastCodRefundQueue(page),
  });

  return (
    <PageContainer>
      <PageHeader title="Steadfast COD Refund Queue" actions={
        <Button variant="outline" render={<Link to="/finance/steadfast-payouts" />}>View remittances</Button>
      } />
      {queue.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading outstanding refunds…</p>
        : queue.isError ? <div className="flex items-center gap-3 text-sm">
          <p role="alert" className="text-destructive">Unable to load outstanding refunds.</p>
          <Button size="sm" variant="outline" onClick={() => void queue.refetch()}>Retry</Button>
        </div> : <>
          <dl className="flex flex-wrap gap-8 rounded-lg border bg-card p-4">
            <div><dt className="text-sm text-muted-foreground">Total refunds payable</dt>
              <dd className="text-lg font-semibold tabular-nums">{money(queue.data.payablePoisha)}</dd></div>
            <div><dt className="text-sm text-muted-foreground">Outstanding consignments</dt>
              <dd className="text-lg font-semibold tabular-nums">{formatNumber(queue.data.count)}</dd></div>
          </dl>
          {!queue.data.rows.length ? <EmptyState title={queue.data.count > 0 ? "No refunds on this page" : "No outstanding Steadfast COD refunds"} /> : (
            <div className="rounded-lg border bg-card">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Order</TableHead>
                  <TableHead>Remittance</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Payable</TableHead>
                  <TableHead><span className="sr-only">Action</span></TableHead>
                </TableRow></TableHeader>
                <TableBody>{queue.data.rows.map((row) => (
                  <TableRow key={row.lineId}>
                    <TableCell>
                      {hasPermission("orders.view") ? <Link className="underline underline-offset-2" to={`/online-orders/${row.saleId}`}>Sale #{row.saleId}</Link>
                        : `Sale #${row.saleId}`}
                      <p className="text-xs text-muted-foreground">Consignment {row.consignment}{row.invoice && ` · Invoice ${row.invoice}`}</p>
                    </TableCell>
                    <TableCell>{row.payoutReference}<p className="text-xs text-muted-foreground">{formatDate(row.payoutPostedAt)}</p></TableCell>
                    <TableCell>
                      <StatusBadge tone={row.status === "needs_approval" || row.status === "payout_reversal_approved" ? "warning" : "neutral"}>
                        {statuses[row.status]}
                      </StatusBadge>
                      {row.approvedPoisha !== null && <p className="text-xs text-muted-foreground">
                        {money(row.approvedPoisha)} approved · {row.method === "bank" ? "Bank transfer" : "Cash"}
                      </p>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(row.payablePoisha)}
                      {row.restoredByReversal && <p className="text-xs text-muted-foreground">Restored by reversal</p>}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="outline" render={<Link to={steadfastCodRefundLink(row.payoutId, row.lineId)} />}>
                        {row.status === "payout_reversal_approved" ? "Review remittance" : "Open refund"}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}</TableBody>
              </Table>
            </div>
          )}
          {(page > 1 || queue.data.hasNext) && <div className="flex items-center gap-3 text-sm">
            <Button size="sm" variant="outline" disabled={page === 1 || queue.isFetching} onClick={() => setPage(page - 1)}>Previous</Button>
            <span>Page {formatNumber(page)}</span>
            <Button size="sm" variant="outline" disabled={!queue.data.hasNext || queue.isFetching} onClick={() => setPage(page + 1)}>Next</Button>
          </div>}
        </>}
    </PageContainer>
  );
}
