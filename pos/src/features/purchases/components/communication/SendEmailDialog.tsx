import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { Mail, Send, TriangleAlert } from "lucide-react";
import { getEmailDraftApi } from "../../purchaseComms.api.js";
import {
  useResetPoTemplate,
  useSavePoTemplate,
  useSendPurchaseEmail,
} from "../../hooks/usePurchaseCommunications.js";

interface SendEmailDialogProps {
  purchaseId: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface ApiErrorShape {
  response?: { status?: number; data?: { code?: string; message?: string } };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Purchase order email with PDF attachment (Phase P3). The backend owns
 * the draft (subject/message template + the supplier's stored email) and
 * attaches the SAME PDF the preview/print serve. The provider's actual
 * result is recorded — sent only when a provider accepted it, failed with
 * the error otherwise. A duplicate send within 5 minutes needs explicit
 * confirmation (409 DUPLICATE_SEND → "Send anyway").
 */
export function SendEmailDialog({
  purchaseId,
  open,
  onOpenChange,
}: SendEmailDialogProps) {
  const draftQuery = useQuery({
    queryKey: ["purchases", "email-draft", purchaseId],
    queryFn: () => getEmailDraftApi(purchaseId),
    enabled: open,
    staleTime: 30_000,
  });
  const draft = draftQuery.data ?? null;
  const send = useSendPurchaseEmail(purchaseId);
  const saveTemplate = useSavePoTemplate();
  const resetPoTemplate = useResetPoTemplate();

  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [touchedDraft, setTouchedDraft] = useState(false);
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);

  // Reset per open; prefill from the draft once it resolves.
  useEffect(() => {
    if (open) {
      setTouchedDraft(false);
      setDuplicateWarning(null);
      send.reset();
    }
  }, [open, send]);

  useEffect(() => {
    if (draft && !touchedDraft) {
      setTo(draft.to ?? "");
      setSubject(draft.subject);
      setMessage(draft.message);
    }
  }, [draft, touchedDraft]);

  const toValid = EMAIL_RE.test(to.trim());
  const canSend =
    (draft?.canSend ?? false) &&
    toValid &&
    subject.trim().length > 0 &&
    message.trim().length > 0 &&
    !send.isPending;

  const handleSend = async (confirmDuplicate: boolean) => {
    setDuplicateWarning(null);
    try {
      const result = await send.mutateAsync({
        to: to.trim(),
        subject: subject.trim(),
        message,
        ...(confirmDuplicate ? { confirmDuplicate: true } : {}),
      });
      if (result.status === "sent") {
        toast.add({
          type: "success",
          title: "Email recorded as sent",
          description: result.dryRun
            ? "Dev console provider — logged server-side, nothing actually sent."
            : `Sent with the PDF attached (${result.attachmentFilename}).`,
        });
      } else {
        toast.add({
          type: "warning",
          title: "Email failed",
          description:
            result.errorMessage ?? "The provider did not accept the message — retry from the history.",
        });
      }
      onOpenChange(false);
    } catch (err) {
      const apiErr = err as ApiErrorShape;
      if (
        apiErr?.response?.status === 409 &&
        apiErr?.response?.data?.code === "DUPLICATE_SEND"
      ) {
        setDuplicateWarning(
          apiErr?.response?.data?.message ??
            "An email to this address was sent less than 5 minutes ago.",
        );
      } else {
        toast.add({
          type: "error",
          title: "Email failed",
          description:
            apiErr?.response?.data?.message ??
            "Could not send the email. Please try again.",
        });
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Mail className="h-4 w-4" />
            Send via Email
          </DialogTitle>
          <DialogDescription>
            The purchase order PDF (
            {draft?.attachmentFilename ?? "generated on send"}) is attached
            automatically. Only a provider-accepted email is recorded as sent.
            {draft && draft.purchaseRevision > 1
              ? ` Sending revision ${draft.purchaseRevision}.`
              : ""}
          </DialogDescription>
        </DialogHeader>

        {draftQuery.isLoading || !draft ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Preparing email…
          </p>
        ) : !draft.canSend ? (
          <p
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {draft.reason}
          </p>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="po-email-to">To</Label>
              <Input
                id="po-email-to"
                type="email"
                value={to}
                onChange={(event) => {
                  setTo(event.target.value);
                  setTouchedDraft(true);
                }}
                placeholder="supplier@example.com"
                data-testid="po-email-to"
              />
              {to.length > 0 && !toValid && (
                <p className="text-xs text-destructive">
                  Enter a valid email address.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="po-email-subject">Subject</Label>
              <Input
                id="po-email-subject"
                value={subject}
                onChange={(event) => {
                  setSubject(event.target.value);
                  setTouchedDraft(true);
                }}
                data-testid="po-email-subject"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="po-email-message">Message</Label>
              <Textarea
                id="po-email-message"
                rows={8}
                value={message}
                onChange={(event) => {
                  setMessage(event.target.value);
                  setTouchedDraft(true);
                }}
                className="font-mono text-xs"
                data-testid="po-email-message"
              />
              <p className="text-xs text-muted-foreground">
                Variables: {"{{items_list}} {{supplier_name}} {{po_number}} {{business_name}} {{total_amount}} {{item_count}} {{expected_delivery}}"}
              </p>
              {draft.usesCustomTemplate && (
                <p className="text-xs text-muted-foreground">
                  Custom default in use ·{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-foreground"
                    onClick={() => resetPoTemplate.mutate("email")}
                    disabled={resetPoTemplate.isPending}
                    data-testid="po-email-reset-default"
                  >
                    {resetPoTemplate.isPending
                      ? "Resetting…"
                      : "Reset to built-in"}
                  </button>
                </p>
              )}
            </div>

            {duplicateWarning && (
              <div className="space-y-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
                <p className="flex items-start gap-2">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                  {duplicateWarning}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleSend(true)}
                  disabled={!canSend}
                  data-testid="po-email-send-anyway"
                >
                  Send anyway
                </Button>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!message.trim() || saveTemplate.isPending}
            onClick={() =>
              saveTemplate.mutate(
                { channel: "email", body: message },
                {
                  onSuccess: () =>
                    toast.add({
                      type: "success",
                      title: "Default message saved",
                      description:
                        "This business's PO emails will prefill with it from now on.",
                    }),
                  onError: () =>
                    toast.add({
                      type: "error",
                      title: "Could not save the default",
                      description: "Please try again.",
                    }),
                },
              )
            }
            data-testid="po-email-save-default"
          >
            {saveTemplate.isPending ? "Saving…" : "Save as default"}
          </Button>
          <Button
            type="button"
            disabled={!canSend || duplicateWarning !== null}
            onClick={() => void handleSend(false)}
            data-testid="po-email-send"
          >
            <Send />
            {send.isPending ? "Sending…" : "Send email"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
