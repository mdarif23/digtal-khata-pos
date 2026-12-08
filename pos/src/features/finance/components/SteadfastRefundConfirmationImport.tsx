import { useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  downloadSteadfastRefundConfirmationTemplate, importSteadfastRefundConfirmations, payoutQueryKey, steadfastCodRefundQueueKey,
  type CodRefundQueueRow,
} from "../sslcommerzPayouts.api";

export function SteadfastRefundConfirmationImport({ templateRows, onClose }: {
  templateRows: CodRefundQueueRow[]; onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File>();
  const [confirmed, setConfirmed] = useState(false);
  const upload = useMutation({
    mutationFn: importSteadfastRefundConfirmations,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: steadfastCodRefundQueueKey });
      void queryClient.invalidateQueries({ queryKey: payoutQueryKey("steadfast") });
      void queryClient.invalidateQueries({ queryKey: ["online-orders"] });
    },
  });
  const recorded = upload.data?.filter(({ success }) => success).length ?? 0;
  const error = isAxiosError<{ message?: string }>(upload.error)
    ? upload.error.response?.data?.message ?? "Unable to confirm the import outcome. Check refund statuses or retry the same CSV."
    : upload.error?.message;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !upload.isPending) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Import bank confirmations</DialogTitle>
          <DialogDescription>Post up to 25 bank transfers already sent for completed follow-ups you claimed.</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (file && confirmed && !upload.isPending) {
            setConfirmed(false);
            upload.mutate(file);
          }
        }}>
          <div className="space-y-2">
            <Button type="button" variant="outline" onClick={() => downloadSteadfastRefundConfirmationTemplate(templateRows)}>
              Download CSV template
            </Button>
            <p className="text-sm text-muted-foreground">
              The template includes your claimed bank refunds on this page. Keep the IDs, enter the actual transfer amount in BDT and its bank reference, and remove rows you haven’t paid.
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="steadfast-refund-confirmation-file">Bank confirmation CSV</Label>
            <Input id="steadfast-refund-confirmation-file" type="file" accept=".csv,text/csv" disabled={upload.isPending}
              onChange={(event) => {
                setFile(event.target.files?.[0]);
                setConfirmed(false);
                upload.reset();
              }} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={confirmed} disabled={upload.isPending} onChange={(event) => setConfirmed(event.target.checked)} />
            I confirm these bank transfers were sent.
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {upload.data && <div className="space-y-2">
            <p role="status" className="text-sm font-medium">{recorded} recorded or already posted · {upload.data.length - recorded} need review</p>
            <ul className="space-y-2">
              {upload.data.map((result) => <li key={result.row} className="rounded-md border p-2 text-sm">
                <p className="font-medium">Record {result.row} · Consignment {result.consignment}</p>
                <p className="break-words">{result.bankReference}</p>
                <p className={result.success ? "text-muted-foreground" : "text-destructive"}>
                  {result.success ? "Payment recorded" : result.message}
                </p>
              </li>)}
            </ul>
          </div>}
          <Button type="submit" disabled={!file || !confirmed || upload.isPending}>
            {upload.isPending ? "Posting…" : "Import and post refunds"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
