import { useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getDenominationsApi, getRegisterReportCountsApi } from "../registers.api";
import { RegisterCountHistory } from "./RegisterCountHistory";

export function RegisterCountReviewDialog({ sessionId, onClose }: { sessionId: number; onClose: () => void }) {
  const review = useQuery({ queryKey: ["register", "report-counts", sessionId], queryFn: () => getRegisterReportCountsApi(sessionId) });
  const denominationConfig = useQuery({ queryKey: ["register", "denominations"], queryFn: getDenominationsApi });
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Register count review</DialogTitle>
          <DialogDescription>Review the first count, record a recount, or verify a submitted count.</DialogDescription>
        </DialogHeader>
        {review.isError ? <p role="alert">Unable to load cash counts.</p>
          : review.isPending ? <p role="status">Loading cash counts…</p>
          : review.data.counts.length === 0 ? <p>No counts are recorded for this shift.</p>
          : <RegisterCountHistory counts={review.data.counts} sessionId={sessionId}
              denominations={denominationConfig.data ?? []} onUpdated={() => void review.refetch()} />}
      </DialogContent>
    </Dialog>
  );
}
