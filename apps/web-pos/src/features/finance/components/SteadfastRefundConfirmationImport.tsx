import { useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/common/StatusBadge";
import { formatCurrency } from "@/lib/format";
import {
  downloadSteadfastRefundConfirmationRejections, downloadSteadfastRefundConfirmationTemplate,
  importSteadfastRefundConfirmations, payoutQueryKey, steadfastCodRefundQueueKey, steadfastRefundConfirmationHistoryKey,
  previewSteadfastRefundConfirmations, type CodRefundQueueRow, type RefundConfirmationPreviewRow,
} from "../sslcommerzPayouts.api";

const previewLabels: Record<RefundConfirmationPreviewRow["status"], string> = {
  matched: "Matched",
  mismatch: "Mismatch",
  duplicate: "Duplicate",
  already_posted: "Already posted",
};

export function SteadfastRefundConfirmationImport({ templateRows, onClose, sourceBatchId }: {
  templateRows: CodRefundQueueRow[]; onClose: () => void; sourceBatchId?: number | undefined;
}) {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File>();
  const [confirmed, setConfirmed] = useState(false);
  const preview = useMutation({ mutationFn: previewSteadfastRefundConfirmations });
  const upload = useMutation({
    mutationFn: importSteadfastRefundConfirmations,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      void queryClient.invalidateQueries({ queryKey: steadfastRefundConfirmationHistoryKey });
      void queryClient.invalidateQueries({ queryKey: payoutQueryKey("steadfast") });
      void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
    },
  });
  const pending = preview.isPending || upload.isPending;
  const matchedRecords = preview.data?.results.filter(({ status }) => status === "matched").map(({ row }) => row) ?? [];
  const previewSource = preview.data?.sourceBatchId ?? sourceBatchId;
  const canRecordReview = previewSource !== undefined && preview.data?.results.some(({ status }) => status === "already_posted");
  const canPost = !!preview.data && (matchedRecords.length > 0 || canRecordReview) && !preview.data.hasFileDuplicates && upload.isIdle;
  const recorded = upload.data?.filter(({ success }) => success).length ?? 0;
  const failure = upload.error ?? preview.error;
  const error = isAxiosError<{ message?: string }>(failure)
    ? failure.response?.data?.message ?? (upload.error
      ? "Unable to confirm the import outcome. Preview the CSV again to check refund statuses."
      : "Unable to preview this CSV.")
    : failure?.message;
  const postingResults = new Map(upload.data?.map((result) => [result.row, result]));
  const rejectedCsv = preview.data?.rejectedCsv;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Import bank confirmations</DialogTitle>
          <DialogDescription>{previewSource === undefined ? "Post up to 25 bank transfers already sent for completed follow-ups you claimed."
            : `Import corrections for original batch #${previewSource}.`}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (preview.data && canPost && confirmed && !pending) {
            setConfirmed(false);
            upload.mutate({ csv: preview.data.csv, records: matchedRecords, sourceBatchId: previewSource });
          }
        }}>
          {previewSource === undefined ? <div className="space-y-2">
            <Button type="button" variant="outline" onClick={() => downloadSteadfastRefundConfirmationTemplate(templateRows)}>
              Download CSV template
            </Button>
            <p className="text-sm text-muted-foreground">
              The template includes your claimed bank refunds on this page. Keep the IDs, enter the actual transfer amount in BDT and its bank reference, and remove rows you haven’t paid.
            </p>
          </div> : <p className="text-sm text-muted-foreground">
            Use the rejected rows CSV and keep its source batch and source record columns when making corrections.
          </p>}
          <div className="space-y-1">
            <Label htmlFor="steadfast-refund-confirmation-file">Bank confirmation CSV</Label>
            <Input id="steadfast-refund-confirmation-file" type="file" accept=".csv,text/csv" disabled={pending}
              onChange={(event) => {
                setFile(event.target.files?.[0]);
                setConfirmed(false);
                preview.reset();
                upload.reset();
              }} />
          </div>
          <Button type="button" variant="outline" disabled={!file || pending} onClick={() => {
            if (file) {
              setConfirmed(false);
              upload.reset();
                preview.mutate({ file, sourceBatchId });
            }
          }}>{preview.isPending ? "Checking…" : "Preview CSV"}</Button>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {preview.data && <div className="space-y-2">
            <p role="status" className="text-sm font-medium">{matchedRecords.length} matched · {preview.data.results.length - matchedRecords.length} skipped</p>
            {preview.data.hasFileDuplicates && <p role="alert" className="text-sm text-destructive">
              Remove duplicate records from the CSV and preview the corrected file before posting.
            </p>}
            {rejectedCsv && <div className="space-y-1">
              <Button type="button" variant="outline" disabled={pending}
                onClick={() => downloadSteadfastRefundConfirmationRejections(rejectedCsv)}>Download rejected rows CSV</Button>
              <p className="text-sm text-muted-foreground">
                Correct the rejected rows, then upload and preview them again. You can keep the rejection columns.
              </p>
            </div>}
            {upload.data && <p role="status" className="text-sm font-medium">
              {upload.data.length ? `${recorded} recorded or already posted · ${upload.data.length - recorded} need review`
                : "Already-posted refunds recorded in batch history."}
            </p>}
            <ul className="space-y-2">
              {preview.data.results.map((result) => {
                const posted = postingResults.get(result.row);
                return <li key={result.row} className="space-y-1 rounded-md border p-2 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <p className="font-medium">Record {result.row} · Consignment {result.consignment}</p>
                    <StatusBadge tone={result.status === "mismatch" || result.status === "duplicate" ? "warning" : "neutral"}>
                      {previewLabels[result.status]}
                    </StatusBadge>
                  </div>
                  <p className="break-words">{result.bankReference} · {formatCurrency(result.amountPoisha / 100)}</p>
                  {result.status !== "matched" && <p className="text-muted-foreground">{result.message}</p>}
                  {posted && <p className={posted.success ? "text-muted-foreground" : "text-destructive"}>
                    {posted.success ? "Payment recorded" : posted.message}
                  </p>}
                </li>;
              })}
            </ul>
          </div>}
          {(canPost || upload.isPending) && <>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={confirmed} disabled={pending} onChange={(event) => setConfirmed(event.target.checked)} />
              I confirm these bank transfers were sent.
            </label>
            <Button type="submit" disabled={!canPost || !confirmed || pending}>
              {upload.isPending ? "Recording…" : matchedRecords.length ? `Post matched refunds (${matchedRecords.length})` : "Record already-posted refunds"}
            </Button>
          </>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
