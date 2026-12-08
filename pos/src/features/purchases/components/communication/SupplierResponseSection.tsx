import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatDate } from "@/features/reports/utils/reportUtils";
import { ClipboardList } from "lucide-react";
import type { SupplierResponseStatus } from "../../purchase.types.js";
import {
  SUPPLIER_RESPONSE_LABELS,
  SUPPLIER_RESPONSE_TONE_CLASS,
} from "../../utils/supplierResponse.js";
import {
  useRecordSupplierResponse,
  useSupplierResponses,
} from "../../hooks/usePurchaseCommunications.js";

interface SupplierResponseSectionProps {
  purchaseId: number;
  currentStatus: SupplierResponseStatus;
  supplierResponseAt: string | null;
  hasSupplier: boolean;
}

type RecordableStatus = Exclude<SupplierResponseStatus, "awaiting_response">;

const RECORDABLE: RecordableStatus[] = [
  "accepted",
  "partially_accepted",
  "changes_requested",
  "rejected",
];

/**
 * Manual supplier response tracking (Phase P5). Recording a response is a
 * bookkeeping action on a SEPARATE status concept: it never touches the
 * purchase lifecycle — supplier acceptance is not goods received, a
 * rejection does not cancel anything. Gated by purchases.edit (same
 * gravity as the outstanding-resolution decisions); the history is
 * visible to everyone with purchases.view.
 */
export function SupplierResponseSection({
  purchaseId,
  currentStatus,
  supplierResponseAt,
  hasSupplier,
}: SupplierResponseSectionProps) {
  const { hasPermission } = usePermissions();
  const canEdit = hasPermission("purchases.edit");
  const [dialogOpen, setDialogOpen] = useState(false);
  const history = useSupplierResponses(purchaseId);
  const record = useRecordSupplierResponse(purchaseId);

  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold">Supplier response</h3>
        {canEdit && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setDialogOpen(true)}
            disabled={!hasSupplier}
            title={
              hasSupplier
                ? undefined
                : "This purchase has no supplier to record a response from."
            }
            data-testid="purchase-record-response"
          >
            <ClipboardList />
            Record response
          </Button>
        )}
      </div>

      <div className="rounded-lg border p-3">
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span
            className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${SUPPLIER_RESPONSE_TONE_CLASS[currentStatus]}`}
            data-testid="purchase-response-status"
          >
            {SUPPLIER_RESPONSE_LABELS[currentStatus]}
          </span>
          {supplierResponseAt && (
            <span className="text-xs text-muted-foreground">
              since {formatDate(supplierResponseAt)}
            </span>
          )}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Recorded manually — acceptance here does not mean goods received;
          receiving happens in the receive flow.
        </p>

        {history.isLoading ? (
          <Skeleton className="mt-3 h-10 w-full" />
        ) : (history.data?.responses.length ?? 0) > 0 ? (
          <ul className="mt-3 space-y-2 border-t pt-3">
            {history.data!.responses.map((response) => (
              <li
                key={response.id}
                className="text-sm"
                data-testid={`purchase-response-${response.id}`}
              >
                <p className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${SUPPLIER_RESPONSE_TONE_CLASS[response.responseStatus]}`}
                  >
                    {SUPPLIER_RESPONSE_LABELS[response.responseStatus]}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {response.respondedAt
                      ? `responded ${formatDate(response.respondedAt)}`
                      : `recorded ${formatDate(response.createdAt)}`}
                    {response.actorName ? ` · by ${response.actorName}` : ""}
                  </span>
                </p>
                {response.notes && (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {response.notes}
                  </p>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 border-t pt-3 text-xs text-muted-foreground">
            No response recorded yet.
          </p>
        )}
      </div>

      <RecordResponseDialog
        purchaseId={purchaseId}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onRecorded={() => setDialogOpen(false)}
        recording={record.isPending}
      />
    </section>
  );
}

function RecordResponseDialog({
  purchaseId,
  open,
  onOpenChange,
  onRecorded,
  recording,
}: {
  purchaseId: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRecorded: () => void;
  recording: boolean;
}) {
  const record = useRecordSupplierResponse(purchaseId);
  const [responseStatus, setResponseStatus] =
    useState<RecordableStatus>("accepted");
  const [notes, setNotes] = useState("");
  const [respondedAt, setRespondedAt] = useState("");

  useEffect(() => {
    if (open) {
      setResponseStatus("accepted");
      setNotes("");
      setRespondedAt("");
    }
  }, [open]);

  const handleSubmit = async () => {
    try {
      await record.mutateAsync({
        responseStatus,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...(respondedAt ? { respondedAt: new Date(respondedAt).toISOString() } : {}),
      });
      toast.add({
        type: "success",
        title: "Response recorded",
        description:
          "Bookkeeping only — receiving still happens in the receive flow.",
      });
      onRecorded();
    } catch (err) {
      const message = (
        err as { response?: { data?: { message?: string } } } | undefined
      )?.response?.data?.message;
      toast.add({
        type: "error",
        title: "Could not record the response",
        description: message ?? "Please try again.",
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Record supplier response</DialogTitle>
          <DialogDescription>
            What the supplier actually said about this purchase order — a
            separate record from receiving and payments.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="supplier-response-status">Response</Label>
            <Select
              value={responseStatus}
              onValueChange={(value) => setResponseStatus(value as RecordableStatus)}
              items={RECORDABLE.map((status) => ({
                value: status,
                label: SUPPLIER_RESPONSE_LABELS[status],
              }))}
            >
              <SelectTrigger id="supplier-response-status" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RECORDABLE.map((status) => (
                  <SelectItem key={status} value={status}>
                    {SUPPLIER_RESPONSE_LABELS[status]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="supplier-response-date">
              Supplier responded on (optional)
            </Label>
            <Input
              id="supplier-response-date"
              type="date"
              value={respondedAt}
              onChange={(event) => setRespondedAt(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="supplier-response-notes">Notes (optional)</Label>
            <Textarea
              id="supplier-response-notes"
              rows={4}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="e.g. accepted full order, confirmed delivery next week"
              data-testid="supplier-response-notes"
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={recording}
            data-testid="supplier-response-submit"
          >
            {recording ? "Recording…" : "Record response"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
