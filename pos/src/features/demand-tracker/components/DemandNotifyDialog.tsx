import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { useNotifyDemandCustomers } from "../hooks/useDemand.js";
import type {
  DemandListRow,
  NotifyCustomersResult,
} from "../types/demand.types.js";

const OUTCOME_LABELS: Record<string, string> = {
  sent: "Sent",
  failed: "Failed",
  skipped: "Skipped",
};

const REASON_LABELS: Record<string, string> = {
  no_provider_configured: "No provider configured — set one in Messages settings",
  transactional_opted_out: "Customer opted out of messages",
  daily_cap_reached: "Daily message cap reached — retry later",
  no_contact_for_channel: "No usable phone/email for this channel",
  customer_not_found: "Customer no longer exists",
  marketing_consent_unverifiable: "Consent could not be verified",
};

/**
 * "Notify customers" (Phase 4): tells everyone who asked for this product
 * that it has arrived, through the existing comms stack — consent, the
 * per-customer daily cap, provider configuration and the message log are
 * all inherited. Already-notified requests are skipped automatically.
 */
export function DemandNotifyDialog({
  demand,
  open,
  onOpenChange,
}: {
  demand: DemandListRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const notify = useNotifyDemandCustomers();
  const [channel, setChannel] = useState<"sms" | "whatsapp" | "email">("sms");
  const [result, setResult] = useState<NotifyCustomersResult | null>(null);

  const send = async () => {
    if (!demand) return;
    try {
      const data = await notify.mutateAsync({ id: demand.id, channel });
      setResult(data);
      if (data.sent > 0) {
        toast.add({
          type: "success",
          title: `${data.sent} customer${data.sent === 1 ? "" : "s"} notified`,
          description: "They asked to be told when this product arrived.",
        });
      } else {
        toast.add({
          type: "info",
          title: "No messages went out",
          description: "Check the per-request reasons below.",
        });
      }
    } catch (error) {
      toast.add({
        type: "error",
        title: "Could not notify customers",
        description: getErrorMessage(error),
      });
    }
  };

  const close = () => {
    setResult(null);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(next) : close())}>
      <DialogContent data-hotkey-ignore className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Notify interested customers</DialogTitle>
          <DialogDescription>
            “{demand?.name}” is in stock. Everyone marked “wants to buy” or
            “notify when available” who hasn’t been told yet gets one
            message. Already-notified requests are skipped.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Channel</Label>
            <Select
              value={channel}
              onValueChange={(value) =>
                setChannel(value as "sms" | "whatsapp" | "email")
              }
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sms">SMS</SelectItem>
                <SelectItem value="whatsapp">WhatsApp</SelectItem>
                <SelectItem value="email">Email</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {result ? (
            <div className="space-y-1.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Result: {result.sent} sent · {result.skipped} skipped ·{" "}
                {result.failed} failed
              </p>
              <ul className="max-h-48 divide-y divide-border overflow-y-auto rounded-lg border text-sm">
                {result.outcomes.map((outcome) => (
                  <li
                    key={outcome.requestId}
                    className="flex items-center justify-between gap-2 px-3 py-2"
                  >
                    <span className="min-w-0 truncate">
                      {outcome.recipient ?? "No contact"}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {OUTCOME_LABELS[outcome.status] ?? outcome.status}
                      {outcome.reason
                        ? ` — ${REASON_LABELS[outcome.reason] ?? outcome.reason}`
                        : ""}
                    </span>
                  </li>
                ))}
              </ul>
              {result.failed > 0 ? (
                <p className="text-xs text-muted-foreground">
                  Failed messages stay retryable — send again once the issue
                  is fixed (e.g. a provider is configured).
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {result ? "Close" : "Cancel"}
          </Button>
          {!result ? (
            <Button onClick={send} disabled={notify.isPending}>
              {notify.isPending ? "Sending…" : "Send notifications"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
