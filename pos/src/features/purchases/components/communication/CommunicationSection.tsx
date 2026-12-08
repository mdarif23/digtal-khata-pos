import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatDate } from "@/features/reports/utils/reportUtils";
import {
  Check,
  ChevronDown,
  ChevronUp,
  FileDown,
  Mail,
  MessageCircle,
  Printer,
  RotateCcw,
  Send,
} from "lucide-react";
import {
  useConfirmWhatsAppSent,
  usePurchaseCommunications,
  useRetryPurchaseEmail,
} from "../../hooks/usePurchaseCommunications.js";
import type { PurchaseCommunication } from "../../purchaseComms.api.js";
import { SendEmailDialog } from "./SendEmailDialog";
import { SendWhatsAppDialog } from "./SendWhatsAppDialog";

const CHANNEL_LABELS: Record<
  PurchaseCommunication["channel"],
  { label: string; icon: typeof MessageCircle }
> = {
  whatsapp: { label: "WhatsApp", icon: MessageCircle },
  email: { label: "Email", icon: Mail },
  pdf_download: { label: "PDF download", icon: FileDown },
  print: { label: "Print", icon: Printer },
};

export const COMMUNICATION_STATUS_LABELS: Record<string, string> = {
  prepared: "Prepared",
  opened: "WhatsApp opened",
  confirmed: "Confirmed sent",
  sent: "Sent",
  failed: "Failed",
  completed: "Completed",
};

function statusToneClass(status: string): string {
  switch (status) {
    case "confirmed":
    case "sent":
    case "completed":
      return "bg-success/10 text-success";
    case "failed":
      return "bg-destructive/10 text-destructive";
    default:
      return "bg-warning/10 text-warning";
  }
}

function CommunicationRow({
  item,
  canCommunicate,
  onConfirmSent,
  confirming,
  onRetry,
  retrying,
  onSendAgain,
}: {
  item: PurchaseCommunication;
  canCommunicate: boolean;
  onConfirmSent: (id: number) => void;
  confirming: boolean;
  onRetry: (id: number) => void;
  retrying: boolean;
  onSendAgain: (channel: "whatsapp" | "email") => void;
}) {
  const channel = CHANNEL_LABELS[item.channel] ?? {
    label: item.channel,
    icon: MessageCircle,
  };
  const Icon = channel.icon;
  const [expanded, setExpanded] = useState(false);
  const hasSnapshot = Boolean(item.messageSnapshot);

  // Row-level evidence actions, gated by purchases.communicate. Each new
  // attempt is a separate record (master §5.4); "Send again" opens the
  // fresh draft for review before anything is recorded.
  const canConfirmSent =
    canCommunicate &&
    item.channel === "whatsapp" &&
    (item.status === "prepared" || item.status === "opened");
  const canRetry =
    canCommunicate && item.channel === "email" && item.status === "failed";
  const canSendAgain =
    canCommunicate &&
    ((item.channel === "whatsapp" && item.status === "confirmed") ||
      (item.channel === "email" && item.status === "sent"));

  return (
    <li
      className="flex items-start gap-2 text-sm"
      data-testid={`purchase-comm-${item.id}`}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{channel.label}</span>
          <span
            className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${statusToneClass(item.status)}`}
          >
            {COMMUNICATION_STATUS_LABELS[item.status] ?? item.status}
          </span>
          {item.purchaseRevision > 1 && (
            <span className="text-xs text-muted-foreground">
              Revision {item.purchaseRevision}
            </span>
          )}
          {item.recipient && (
            <span className="font-mono text-xs text-muted-foreground">
              {item.channel === "email" ? item.recipient : `+${item.recipient}`}
            </span>
          )}
        </p>
        {item.subject && (
          <p className="truncate text-xs text-muted-foreground">
            {item.subject}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {formatDate(item.createdAt)}
          {item.sentAt ? ` · sent ${formatDate(item.sentAt)}` : ""}
          {item.actorName ? ` · by ${item.actorName}` : ""}
        </p>
        {item.errorMessage && (
          <p className="text-xs text-destructive">{item.errorMessage}</p>
        )}
        {hasSnapshot && (
          <div className="mt-1">
            <button
              type="button"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setExpanded((prev) => !prev)}
              data-testid={`purchase-comm-expand-${item.id}`}
            >
              {expanded ? <ChevronUp /> : <ChevronDown />}
              {expanded ? "Hide message" : "View message"}
            </button>
            {expanded && (
              <pre className="mt-1 whitespace-pre-wrap rounded-md bg-muted/60 p-2 font-mono text-xs">
                {item.messageSnapshot}
              </pre>
            )}
          </div>
        )}
      </div>
      {(canConfirmSent || canRetry || canSendAgain) && (
        <div className="flex shrink-0 gap-1">
          {canConfirmSent && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={confirming}
              onClick={() => onConfirmSent(item.id)}
              data-testid={`purchase-comm-confirm-${item.id}`}
            >
              <Check />
              {confirming ? "Recording…" : "Mark as sent"}
            </Button>
          )}
          {canRetry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={retrying}
              onClick={() => onRetry(item.id)}
              data-testid={`purchase-comm-retry-${item.id}`}
            >
              <RotateCcw />
              {retrying ? "Retrying…" : "Retry"}
            </Button>
          )}
          {canSendAgain && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onSendAgain(item.channel as "whatsapp" | "email")}
              data-testid={`purchase-comm-send-again-${item.id}`}
            >
              <Send />
              Send again
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Communication panel on the purchase details drawer (Phases P2-P4): the
 * WhatsApp Click-to-Chat and email entry points plus the evidence-based
 * history timeline (prepared → opened → confirmed — never "delivered"),
 * with per-row actions, expandable message snapshots, and offset-paged
 * load-more. History is visible to everyone with purchases.view; all
 * actions require purchases.communicate.
 */
export function CommunicationSection({
  purchaseId,
  supplierName,
}: {
  purchaseId: number;
  supplierName: string | null;
}) {
  const { hasPermission } = usePermissions();
  const canCommunicate = hasPermission("purchases.communicate");
  const [whatsappOpen, setWhatsappOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const history = usePurchaseCommunications(purchaseId);
  const retryEmail = useRetryPurchaseEmail(purchaseId);
  const confirmSent = useConfirmWhatsAppSent(purchaseId);

  const handleRetry = (communicationId: number) => {
    retryEmail.mutate(communicationId, {
      onSuccess: (result) => {
        if (result.status === "sent") {
          toast.add({
            type: "success",
            title: "Retry recorded as sent",
            description: `The email left with the PDF attached (${result.attachmentFilename}).`,
          });
        } else {
          toast.add({
            type: "warning",
            title: "Retry failed again",
            description:
              result.errorMessage ?? "The provider did not accept the message.",
          });
        }
      },
      onError: () => {
        toast.add({
          type: "error",
          title: "Retry failed",
          description: "Could not retry the email. Please try again.",
        });
      },
    });
  };

  const handleConfirmSent = (communicationId: number) => {
    confirmSent.mutate(communicationId, {
      onSuccess: () => {
        toast.add({
          type: "success",
          title: "Recorded as sent",
          description:
            "Marked confirmed because you said you sent it — delivery is not verified by ezPos.",
        });
      },
      onError: () => {
        toast.add({
          type: "error",
          title: "Confirmation failed",
          description: "Could not confirm the send. Please try again.",
        });
      },
    });
  };

  const handleSendAgain = (channel: "whatsapp" | "email") => {
    if (channel === "whatsapp") setWhatsappOpen(true);
    else setEmailOpen(true);
  };

  const communications =
    history.data?.pages.flatMap((page) => page.communications) ?? [];
  const total = history.data?.pages[0]?.total ?? 0;
  const loaded = communications.length;

  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold">Communication</h3>
        {canCommunicate && (
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEmailOpen(true)}
              data-testid="purchase-send-email"
            >
              <Mail />
              Email
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setWhatsappOpen(true)}
              data-testid="purchase-send-whatsapp"
            >
              <MessageCircle />
              WhatsApp
            </Button>
          </div>
        )}
      </div>

      {history.isLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : communications.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No communication recorded yet
          {supplierName ? ` with ${supplierName}` : ""}.
        </p>
      ) : (
        <>
          <ul className="space-y-2 rounded-lg border p-3">
            {communications.map((item) => (
              <CommunicationRow
                key={item.id}
                item={item}
                canCommunicate={canCommunicate}
                onConfirmSent={handleConfirmSent}
                confirming={confirmSent.isPending}
                onRetry={handleRetry}
                retrying={retryEmail.isPending}
                onSendAgain={handleSendAgain}
              />
            ))}
          </ul>
          {history.hasNextPage && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mt-2 w-full"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
              data-testid="purchase-comm-load-more"
            >
              {history.isFetchingNextPage
                ? "Loading…"
                : `Load older communications (${loaded} of ${total})`}
            </Button>
          )}
        </>
      )}

      <SendWhatsAppDialog
        purchaseId={purchaseId}
        open={whatsappOpen}
        onOpenChange={setWhatsappOpen}
      />
      <SendEmailDialog
        purchaseId={purchaseId}
        open={emailOpen}
        onOpenChange={setEmailOpen}
      />
    </section>
  );
}
