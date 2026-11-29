import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatDate } from "@/features/reports/utils/reportUtils";
import {
  FileDown,
  Mail,
  MessageCircle,
  Printer,
  RotateCcw,
} from "lucide-react";
import {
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

const STATUS_LABELS: Record<string, string> = {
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
  canRetry,
  onRetry,
  retrying,
}: {
  item: PurchaseCommunication;
  canRetry: boolean;
  onRetry: (id: number) => void;
  retrying: boolean;
}) {
  const channel = CHANNEL_LABELS[item.channel] ?? {
    label: item.channel,
    icon: MessageCircle,
  };
  const Icon = channel.icon;
  // Failed emails are retryable as a NEW attempt (Phase P3); WhatsApp
  // records have nothing to retry (they cannot fail server-side).
  const retryable = canRetry && item.channel === "email" && item.status === "failed";
  return (
    <li className="flex items-start gap-2 text-sm" data-testid={`purchase-comm-${item.id}`}>
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{channel.label}</span>
          <span
            className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${statusToneClass(item.status)}`}
          >
            {STATUS_LABELS[item.status] ?? item.status}
          </span>
          {item.recipient && (
            <span className="font-mono text-xs text-muted-foreground">
              {item.channel === "email" ? item.recipient : `+${item.recipient}`}
            </span>
          )}
        </p>
        <p className="text-xs text-muted-foreground">
          {formatDate(item.createdAt)}
          {item.actorName ? ` · by ${item.actorName}` : ""}
        </p>
        {item.errorMessage && (
          <p className="text-xs text-destructive">{item.errorMessage}</p>
        )}
      </div>
      {retryable && (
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
    </li>
  );
}

/**
 * Communication panel on the purchase details drawer (Phase P2): the
 * WhatsApp Click-to-Chat entry point plus the evidence-based history
 * timeline (prepared → opened → confirmed — never "delivered"). History is
 * visible to everyone with purchases.view; sending requires
 * purchases.communicate.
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
      ) : (history.data?.communications.length ?? 0) === 0 ? (
        <p className="text-sm text-muted-foreground">
          No communication recorded yet
          {supplierName ? ` with ${supplierName}` : ""}.
        </p>
      ) : (
        <ul className="space-y-2 rounded-lg border p-3">
          {history.data!.communications.map((item) => (
            <CommunicationRow
              key={item.id}
              item={item}
              canRetry={canCommunicate}
              onRetry={handleRetry}
              retrying={retryEmail.isPending}
            />
          ))}
        </ul>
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
