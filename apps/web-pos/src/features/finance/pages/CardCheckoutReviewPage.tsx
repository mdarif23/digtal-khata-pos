import { useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { RefundPayoutQueue } from "../components/RefundPayoutQueue";
import { PaymentDiscrepancies } from "../components/PaymentDiscrepancies";
import { OperationalExceptions } from "../components/OperationalExceptions";
import { FinancialLossSettings } from "../components/FinancialLossSettings";
import {
  getCardCheckoutReviews, recordExternalCardRefund, retryCardCheckout,
  type CardCheckoutReview, type ReviewView,
} from "../cardCheckoutReview.api";

const reviewKey = ["finance", "card-checkout-reviews"] as const;
const reasons: Record<string, string> = {
  hold_expired: "Stock hold expired before the sale finalized",
  stock_unavailable: "Stock is unavailable",
  total_changed: "Cart total changed after payment",
  provider_details: "Provider details or risk status need verification",
  sale_failed: "Sale could not be finalized",
};

function reviewReason(reason: string | null) {
  return (reason && reasons[reason]) || "The verified payment has no completed sale";
}

export default function CardCheckoutReviewPage() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<ReviewView>("open");
  const [page, setPage] = useState(1);
  const [refund, setRefund] = useState<CardCheckoutReview | null>(null);
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const queue = useQuery({
    queryKey: [...reviewKey, view, page],
    queryFn: () => getCardCheckoutReviews(view, page),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: reviewKey });
  const notifyError = (error: unknown) => {
    const message = isAxiosError<{ message?: string }>(error) ? error.response?.data?.message : undefined;
    toast.add({ type: "error", title: message || "Unable to update the payment review." });
    void refresh();
  };
  const retry = useMutation({
    mutationFn: retryCardCheckout,
    onSuccess: (result) => {
      if (result.status === "completed") {
        toast.add({ type: "success", title: "Sale finalized" });
      } else {
        toast.add({ type: "info", title: "Payment still needs review", description: reviewReason(result.reason) });
      }
      return refresh();
    },
    onError: notifyError,
  });
  const record = useMutation({
    mutationFn: ({ id, refundReference, refundNote }: { id: string; refundReference: string; refundNote: string }) =>
      recordExternalCardRefund(id, refundReference, refundNote),
    onSuccess: () => {
      setRefund(null);
      toast.add({ type: "success", title: "External refund recorded" });
      return refresh();
    },
    onError: notifyError,
  });

  return (
    <PageContainer>
      <PageHeader
        title="Payment Review"
        description="Review SSLCommerz payments that were verified without a completed sale."
        actions={<Button variant="outline" onClick={() => void queue.refetch()} disabled={queue.isFetching}>Refresh</Button>}
      />
      <RefundPayoutQueue />
      <PaymentDiscrepancies />
      <OperationalExceptions />
      <FinancialLossSettings />
      <div className="flex gap-2" aria-label="Review status">
        {(["open", "resolved"] as const).map((filter) => (
          <Button key={filter} variant={view === filter ? "default" : "outline"} aria-pressed={view === filter}
            onClick={() => { setView(filter); setPage(1); }}>
            {filter === "open" ? "Open" : "Resolved"}
          </Button>
        ))}
      </div>
      {queue.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading reviews…</p>
        : queue.isError ? <p role="alert" className="text-sm text-destructive">Unable to load payment reviews.</p>
        : queue.data.rows.length === 0 ? (
          <EmptyState title={view === "open" ? "No payments need review on this page" : "No resolved payments on this page"} />
        ) : (
          <div className="overflow-hidden rounded-lg border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Transaction</TableHead>
                  <TableHead>Location</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>{view === "open" ? "Reason" : "Resolution"}</TableHead>
                  {view === "open" && <TableHead>Actions</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {queue.data.rows.map((row) => (
                  <TableRow key={row.checkoutId}>
                    <TableCell>
                      <p className="font-mono text-xs">{row.transactionId}</p>
                      <p className="text-xs text-muted-foreground">{row.paymentMethod === "bangla_qr" ? "Bangla QR" : "Card"}</p>
                      {row.providerInvoiceId && <p className="text-xs text-muted-foreground">Invoice ref {row.providerInvoiceId}</p>}
                      {row.providerReference && <p className="text-xs text-muted-foreground">Bank ref {row.providerReference}</p>}
                      <p className="text-xs text-muted-foreground">{formatDateTime(row.verifiedAt ?? row.createdAt)}</p>
                    </TableCell>
                    <TableCell>{row.location ?? "—"}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatCurrency(row.providerAmount ?? row.amount)}
                      {row.providerAmount !== null && row.providerAmount !== row.amount && (
                        <p className="text-xs text-muted-foreground">Expected {formatCurrency(row.amount)}</p>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {view === "open" ? reviewReason(row.reason) : row.status === "refunded" ? (
                        <>
                          <p>Refund recorded · {row.refundReference}</p>
                          <p className="text-xs text-muted-foreground">{row.refundNote}</p>
                        </>
                      ) : `Sale #${row.saleId} finalized`}
                      {row.reviewedAt && <p className="text-xs text-muted-foreground">{formatDateTime(row.reviewedAt)}</p>}
                    </TableCell>
                    {view === "open" && (
                      <TableCell>
                        <div className="flex flex-wrap gap-2">
                          {row.providerReference && (
                            <Button size="sm" variant="outline" disabled={retry.isPending || record.isPending}
                              onClick={() => retry.mutate(row.checkoutId)}>Retry sale</Button>
                          )}
                          <Button size="sm" variant="outline" disabled={retry.isPending || record.isPending}
                            onClick={() => { setReference(""); setNote(""); setRefund(row); }}>Record refund</Button>
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      {(page > 1 || queue.data?.hasNext) && (
        <div className="flex items-center gap-3 text-sm">
          <Button size="sm" variant="outline" disabled={page === 1 || queue.isFetching} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {page}</span>
          <Button size="sm" variant="outline" disabled={!queue.data?.hasNext || queue.isFetching} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
      <Dialog open={refund !== null} onOpenChange={(open) => { if (!open && !record.isPending) setRefund(null); }}>
        <DialogContent>
          <form className="space-y-4" onSubmit={(event) => {
            event.preventDefault();
            if (refund && !record.isPending) record.mutate({ id: refund.checkoutId, refundReference: reference, refundNote: note });
          }}>
            <DialogHeader>
              <DialogTitle>Record a completed refund</DialogTitle>
              <DialogDescription>
                Complete the full refund in SSLCommerz first. Enter its reference to close this review in ezPos.
              </DialogDescription>
            </DialogHeader>
            <p className="text-sm">
              {refund?.transactionId} · {formatCurrency(refund?.providerAmount ?? refund?.amount)}
            </p>
            <div className="space-y-2">
              <Label htmlFor="card-refund-reference">SSLCommerz refund reference</Label>
              <Input id="card-refund-reference" value={reference} onChange={(event) => setReference(event.target.value)} required minLength={4} maxLength={120} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="card-refund-note">Review note</Label>
              <Input id="card-refund-note" value={note} onChange={(event) => setNote(event.target.value)} required minLength={5} maxLength={500} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={record.isPending} onClick={() => setRefund(null)}>Cancel</Button>
              <Button type="submit" disabled={record.isPending || reference.trim().length < 4 || note.trim().length < 5}>Record refund</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}
