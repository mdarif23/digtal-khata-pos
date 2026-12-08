import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getPayout, payoutQueryKey, steadfastCodRefundLink } from "../sslcommerzPayouts.api";
import { canEditSteadfastCodRefund, SteadfastCodRefundLine } from "./SteadfastCodRefundLine";

export function SteadfastRefundPaymentDialog({ payoutId, lineId, consignment, onClose }: {
  payoutId: number; lineId: number; consignment: string; onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: [...payoutQueryKey("steadfast"), "detail", payoutId],
    queryFn: () => getPayout(payoutId, "steadfast"),
    refetchOnMount: "always",
  });
  const line = detail.data?.lines.find((item) => item.id === lineId && item.unexpectedCod);
  const canPay = !!detail.data && canEditSteadfastCodRefund(detail.data);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Process refund</DialogTitle>
          <DialogDescription>Consignment {consignment}{detail.data && ` · Remittance ${detail.data.reference}`}</DialogDescription>
        </DialogHeader>
        {detail.isPending || (detail.isFetching && !detail.isFetchedAfterMount) ? <p role="status" className="text-sm">Loading refund…</p>
          : detail.isError ? <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">Unable to load this refund.</p>
            <Button size="sm" variant="outline" onClick={() => void detail.refetch()}>Retry</Button>
          </div>
          : !line ? <p role="alert" className="text-sm">This refund is unavailable on the remittance.</p>
          : <>
            {!canPay && <p className="text-sm">Review the remittance before processing this refund.</p>}
            {canPay && line.codRefundPayablePoisha === 0 && <p role="status" className="text-sm">This refund has no outstanding balance.</p>}
            <SteadfastCodRefundLine line={line} payoutId={payoutId} canEdit={canPay} allowReversal={false} />
            <div className="flex justify-end">
              <Button size="sm" variant="outline" nativeButton={false} render={<Link to={steadfastCodRefundLink(payoutId, lineId)} />}>View remittance</Button>
            </div>
          </>}
      </DialogContent>
    </Dialog>
  );
}
