import { useMemo, useRef, useState } from "react";
import { getErrorMessage } from "@/utils/getErrorMessage";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { createPaymentIntentApi, recoverPaymentIntentApi, type PaymentIntentResponse } from "../../sales.api.js";

const tk = (n: number) => `৳${n.toFixed(2)}`;

// A resumed session can have been created from a different browser.
// Only return to this POS for the mock gateway or the hosted provider.
function paymentUrl(intent: PaymentIntentResponse | null): string | null {
  if (intent?.status !== "pending" || !intent.gatewayUrl) return null;
  try {
    const url = new URL(intent.gatewayUrl);
    if (url.username || url.password) return null;
    if (intent.provider === "mock" && url.origin === window.location.origin && url.pathname === "/payment/return") {
      return url.href;
    }
    if (intent.provider === "sslcommerz" &&
        ["https://sandbox.sslcommerz.com", "https://securepay.sslcommerz.com"].includes(url.origin)) {
      return url.href;
    }
  } catch {
    // Keep the original payment available for server-side verification.
  }
  return null;
}

/**
 * Collect an outstanding due through a verified electronic payment
 * (Module 3 architecture): creates a payment intent server-side, sends the
 * customer's browser to the provider's gateway, and the return handler
 * page (/payment/return) verifies the result before any money is recorded.
 * Never trusts a redirect — the backend re-verifies with the provider.
 */
export function PaymentIntentDialog({
  sale,
  open,
  onOpenChange,
}: {
  sale: {
    id: number;
    invoiceNumber: string;
    dueAmount: number;
  };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const due = Math.max(0, Number(sale.dueAmount ?? 0));
  const [amount, setAmount] = useState<string>(due.toFixed(2));
  const [method, setMethod] = useState<"bangla_qr" | "card">("bangla_qr");
  const [provider, setProvider] = useState<"mock" | "sslcommerz">("mock");
  const [busy, setBusy] = useState(false);
  const [message,setMessage]=useState("");
  const [existing,setExisting]=useState<PaymentIntentResponse|null>(null);
  const key = useRef<string | null>(null);
  const resumeUrl = paymentUrl(existing);

  function showStatus(intent:PaymentIntentResponse|null) {
    setExisting(intent);
    if (!intent || intent.status==="failed" || intent.status==="cancelled") {
      key.current=null;
      setMessage("No payment is pending. Refresh the invoice balance before collecting again.");
    } else if (intent.status==="captured") {
      setMessage("Payment recorded. Refresh the invoice balance.");
    } else if (intent.status==="review") {
      setMessage("Confirmed charge needs settlement review. Do not charge again.");
    } else {
      setMessage(`Payment #${intent.intentId} for ${tk(intent.amount)} is pending. Check this payment before collecting again.`);
    }
  }

  async function recover() {
    setBusy(true);
    try { showStatus(await recoverPaymentIntentApi(sale.id)); }
    catch { setExisting(null); setMessage("Unable to verify payment. Keep the original reference and check again."); }
    finally { setBusy(false); }
  }

  const parsedAmount = useMemo(() => Number(amount), [amount]);
  const valid =
    Number.isFinite(parsedAmount) &&
    parsedAmount > 0 &&
    parsedAmount <= due;

  async function start() {
    if (!valid || busy || message) return;
    setBusy(true);
    try {
      const origin = window.location.origin;
      // The idempotency key doubles as the gateway tran_id — the provider's
      // redirect carries it back, so the return page can verify by tranId.
      key.current ??= crypto.randomUUID();
      const tranId = key.current;
      const intent = await createPaymentIntentApi(sale.id, {
        provider,
        method,
        amount: parsedAmount,
        idempotencyKey: tranId,
        redirectUrls: {
          success: `${origin}/payment/return?intent=success&tran=${encodeURIComponent(tranId)}`,
          fail: `${origin}/payment/return?intent=failed`,
          cancel: `${origin}/payment/return?intent=cancelled`,
        },
      });
      const gatewayUrl = paymentUrl(intent);
      if (!gatewayUrl) {
        showStatus(intent);
        setBusy(false);
        return;
      }
      toast.add({
        type: "info",
        description: "Redirecting to the payment provider…",
        priority: "high",
      });
      // Same-tab redirect: the gateway sends the customer back to
      // /payment/return, which verifies server-side before recording.
      window.location.href = gatewayUrl;
    } catch (err) {
      setMessage("Check payment status before starting another collection.");
      toast.add({
        type: "error",
        description:
          getErrorMessage(err),
        priority: "high",
      });
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Collect due — {sale.invoiceNumber}
          </DialogTitle>
          <DialogDescription>
            Outstanding due: {tk(due)}. The payment is verified with the
            provider before the sale is updated — a redirect alone never
            records money.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Amount</span>
            <Input
              disabled={busy || !!message}
              type="number"
              min={0.01}
              max={due}
              step={0.01}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-sm">
              <span className="mb-1 block font-medium">Method</span>
              <select
                className="w-full rounded-md border bg-background p-2 text-sm"
                disabled={busy || !!message}
                value={method}
                onChange={(e) =>
                  setMethod(e.target.value as "bangla_qr" | "card")
                }
              >
                <option value="bangla_qr">bKash / Nagad QR</option>
                <option value="card">Card (gateway page)</option>
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block font-medium">Provider</span>
              <select
                className="w-full rounded-md border bg-background p-2 text-sm"
                disabled={busy || !!message}
                value={provider}
                onChange={(e) =>
                  setProvider(e.target.value as "mock" | "sslcommerz")
                }
              >
                <option value="mock">Sandbox (mock)</option>
                <option value="sslcommerz">SSLCommerz</option>
              </select>
            </label>
          </div>
          {message && <p role="status" className="text-sm">{message}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={()=>void recover()}>Check payment status</Button>
            {resumeUrl && (
              <Button disabled={busy} onClick={() => window.location.assign(resumeUrl)}>Resume payment</Button>
            )}
            <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
              Close
            </Button>
            <Button disabled={busy || !valid || !!message} onClick={() => void start()}>
              {busy ? "Starting…" : "Continue to payment"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
