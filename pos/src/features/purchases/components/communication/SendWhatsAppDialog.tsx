import { useEffect, useRef, useState } from "react";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { Check, Copy, ExternalLink, MessageCircle } from "lucide-react";
import { getWhatsAppDraftApi, type PreparedWhatsAppCommunication } from "../../purchaseComms.api.js";
import {
  useConfirmWhatsAppSent,
  useMarkWhatsAppOpened,
  usePrepareWhatsApp,
  useResetPoTemplate,
  useSavePoTemplate,
} from "../../hooks/usePurchaseCommunications.js";

interface SendWhatsAppDialogProps {
  purchaseId: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Backend error message when present, else the caller's fallback. */
function apiErrorMessage(err: unknown, fallback: string): string {
  const response = (
    err as { response?: { data?: { message?: string } } } | undefined
  )?.response;
  return response?.data?.message ?? fallback;
}

/**
 * WhatsApp Click-to-Chat for purchase orders (Phase P2). The backend owns
 * the template and the recipient (resolved from the supplier record — the
 * client never supplies a phone number). The user reviews/edits the
 * message, ezPos records it as `prepared`, WhatsApp opens with the
 * message pre-filled, and the record only becomes `confirmed` when the
 * user attests they pressed send. Delivery/read are NEVER claimed.
 */
export function SendWhatsAppDialog({
  purchaseId,
  open,
  onOpenChange,
}: SendWhatsAppDialogProps) {
  const draftQuery = useQuery({
    queryKey: ["purchases", "whatsapp-draft", purchaseId],
    queryFn: () => getWhatsAppDraftApi(purchaseId),
    enabled: open,
    staleTime: 30_000,
  });
  const draft = draftQuery.data ?? null;

  const prepare = usePrepareWhatsApp(purchaseId);
  const markOpened = useMarkWhatsAppOpened(purchaseId);
  const confirmSent = useConfirmWhatsAppSent(purchaseId);
  const saveTemplate = useSavePoTemplate();
  const resetPoTemplate = useResetPoTemplate();

  const [editedMessage, setEditedMessage] = useState<string | null>(null);
  const [useWhatsAppNumber, setUseWhatsAppNumber] = useState<boolean | undefined>(
    undefined,
  );
  const [copied, setCopied] = useState(false);
  const [prepared, setPrepared] = useState<PreparedWhatsAppCommunication | null>(
    null,
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Reset per open: fresh draft, fresh chooser, nothing prepared.
  useEffect(() => {
    if (open) {
      setEditedMessage(null);
      setUseWhatsAppNumber(undefined);
      setCopied(false);
      setPrepared(null);
    }
  }, [open]);

  const message = editedMessage ?? draft?.message ?? "";

  // The draft default recipient is the WhatsApp number (phone fallback);
  // when the user explicitly picks "Phone", the draft's alternative is the
  // number that will be used. Once prepared, the recorded one wins.
  const effectiveRecipient =
    useWhatsAppNumber === false
      ? (draft?.alternativePhone ?? draft?.recipientPhone)
      : (draft?.recipientPhone ?? null);

  const canSend = (draft?.canSend ?? false) && !prepare.isPending;

  const handleOpenWhatsApp = async () => {
    try {
      const result = await prepare.mutateAsync({
        message,
        ...(useWhatsAppNumber !== undefined ? { useWhatsAppNumber } : {}),
      });
      setPrepared(result);
      // Open wa.me with the message pre-filled; the user sends it manually.
      window.open(result.waMeUrl, "_blank", "noopener,noreferrer");
      // Best-effort honest state: the window opened on this device.
      markOpened.mutate(result.id);
    } catch (err) {
      toast.add({
        type: "error",
        title: "WhatsApp preparation failed",
        description: apiErrorMessage(
          err,
          "Could not record the message. Please try again.",
        ),
      });
    }
  };

  const handleConfirmSent = async () => {
    if (!prepared) return;
    try {
      await confirmSent.mutateAsync(prepared.id);
      toast.add({
        type: "success",
        title: "Recorded as sent",
        description:
          "Marked confirmed because you said you sent it — delivery is not verified by ezPos.",
      });
      onOpenChange(false);
    } catch (err) {
      toast.add({
        type: "error",
        title: "Confirmation failed",
        description: apiErrorMessage(
          err,
          "Could not confirm the send. Please try again.",
        ),
      });
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message);
    } catch {
      textareaRef.current?.select();
      document.execCommand("copy");
    }
    setCopied(true);
    toast.add({ type: "success", title: "Message copied." });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageCircle className="h-4 w-4" />
            Send via WhatsApp
          </DialogTitle>
          <DialogDescription>
            WhatsApp opens with the message pre-filled — attach the downloaded
            PDF and send it yourself. ezPos records prepared → opened →
            confirmed; delivery is never assumed.
          </DialogDescription>
        </DialogHeader>

        {draftQuery.isLoading || !draft ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Preparing message…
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
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
              <p>
                <span className="text-muted-foreground">To: </span>
                <span className="font-medium">{draft.supplierName ?? "—"}</span>
              </p>
              <p>
                <span className="text-muted-foreground">Number: </span>
                <span className="font-mono">
                  +{prepared?.recipientPhone ?? effectiveRecipient ?? "—"}
                </span>
                {draft.purchaseRevision > 1 && (
                  <span className="ml-2 inline-flex rounded-full border px-2 py-0.5 text-xs">
                    Revision {draft.purchaseRevision}
                  </span>
                )}
              </p>
              {draft.alternativePhone && !prepared && (
                <div className="mt-2 flex gap-2 text-xs">
                  <Button
                    type="button"
                    size="sm"
                    variant={useWhatsAppNumber === undefined ? "secondary" : "outline"}
                    onClick={() => setUseWhatsAppNumber(undefined)}
                  >
                    Default
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={useWhatsAppNumber === true ? "secondary" : "outline"}
                    onClick={() => setUseWhatsAppNumber(true)}
                  >
                    WhatsApp number
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={useWhatsAppNumber === false ? "secondary" : "outline"}
                    onClick={() => setUseWhatsAppNumber(false)}
                  >
                    Phone
                  </Button>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="whatsapp-message">Message</Label>
              <Textarea
                id="whatsapp-message"
                ref={textareaRef}
                rows={8}
                value={message}
                onChange={(event) => setEditedMessage(event.target.value)}
                className="font-mono text-xs"
                disabled={prepared !== null}
              />
              <p className="text-xs text-muted-foreground">
                Variables: {"{{items_list}} {{supplier_name}} {{po_number}} {{business_name}} {{total_amount}} {{item_count}} {{expected_delivery}}"}
              </p>
              {draft.usesCustomTemplate && !prepared && (
                <p className="text-xs text-muted-foreground">
                  Custom default in use ·{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-foreground"
                    onClick={() => resetPoTemplate.mutate("whatsapp")}
                    disabled={resetPoTemplate.isPending}
                    data-testid="whatsapp-reset-default"
                  >
                    {resetPoTemplate.isPending
                      ? "Resetting…"
                      : "Reset to built-in"}
                  </button>
                </p>
              )}
            </div>
          </div>
        )}

        <DialogFooter>
          {!prepared ? (
            <>
              <Button type="button" variant="outline" onClick={() => void handleCopy()}>
                {copied ? <Check /> : <Copy />}
                {copied ? "Copied" : "Copy message"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={!message.trim() || saveTemplate.isPending}
                onClick={() =>
                  saveTemplate.mutate(
                    { channel: "whatsapp", body: message },
                    {
                      onSuccess: () =>
                        toast.add({
                          type: "success",
                          title: "Default message saved",
                          description:
                            "This business's PO messages will prefill with it from now on.",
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
                data-testid="whatsapp-save-default"
              >
                {saveTemplate.isPending ? "Saving…" : "Save as default"}
              </Button>
              <Button
                type="button"
                disabled={!canSend}
                onClick={() => void handleOpenWhatsApp()}
                data-testid="whatsapp-open"
              >
                <ExternalLink />
                {prepare.isPending ? "Recording…" : "Open WhatsApp"}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Not yet — close
              </Button>
              <Button
                type="button"
                onClick={() => void handleConfirmSent()}
                disabled={confirmSent.isPending}
                data-testid="whatsapp-confirm-sent"
              >
                <Check />
                {confirmSent.isPending ? "Recording…" : "Mark as sent"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
