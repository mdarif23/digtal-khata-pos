"use client";

import { Suspense, useEffect, useState } from "react";
import { useBn } from "../locale";
import { useAuth } from "../providers/auth-provider";
import { useRouter, useSearchParams } from "next/navigation";
import { track } from "@/lib/events";
import Link from "next/link";
import { CheckCircle2, Clock, XCircle } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { fetchPayments, verifyPayment } from "@/lib/api/portal";

type State =
  | { kind: "working" }
  | { kind: "verified"; already: boolean }
  | { kind: "pending"; reason?: string }
  | { kind: "failed"; message: string };

function PaymentSuccessInner({ historyOnly }: { historyOnly: boolean }) {
  const bn = useBn();
  const searchParams = useSearchParams();
  const { status, businesses } = useAuth();
  const router = useRouter();
  const [outcomeState, setState] = useState<State>({ kind: "working" });
  const [attempts, setAttempts] = useState(0);

  const paymentId = Number(searchParams.get("paymentId"));
  const businessId = Number(searchParams.get("businessId"));
  // The gateway appends its own params (val_id, tran_id, status).
  const valId = historyOnly ? "" : searchParams.get("val_id") ?? "";

  const valid =
    Number.isSafeInteger(paymentId) &&
    paymentId > 0 &&
    Number.isSafeInteger(businessId) &&
    businessId > 0;
  const permitted =
    status === "authenticated" &&
    businesses.some((b) => b.businessId === businessId);
  const state: State =
    status === "loading"
      ? { kind: "working" }
      : valid && !permitted
        ? {
            kind: "failed",
            message: bn
              ? "এই ব্যবসার অনুমোদিত অ্যাকাউন্টে লগইন করে বিল দেখুন।"
              : "Sign in with an account that has access to this business to review billing.",
          }
        : valid
          ? outcomeState
          : {
              kind: "failed",
              message: bn
                ? "লিংকে পেমেন্টের তথ্য নেই।"
                : "This link is missing its payment reference.",
            };
  useEffect(() => {
    if (!valid || !permitted) return;
    let cancelled = false;
    void (async () => {
      // An IPN may arrive without a browser validation ID. Read the matching
      // payment from the authenticated history instead of submitting an empty ID.
      if (!valId) {
        const history = await fetchPayments(businessId);
        if (cancelled) return;
        if (!history.ok || !Array.isArray(history.data)) {
          setState({
            kind: "failed",
            message: bn
              ? "পেমেন্টের তথ্য লোড হয়নি। বিল দেখুন।"
              : "Could not load payment history. Review billing.",
          });
          return;
        }
        const match = history.data.find((p) => p.id === paymentId);
        if (!match) {
          setState({ kind: "failed", message: bn ? "পেমেন্টের তথ্য পাওয়া যায়নি।" : "No matching payment was found. Review billing." });
        } else if (match.status === "succeeded")
          setState({ kind: "verified", already: true });
        else if (
          match &&
          ["failed", "canceled", "verification_failed"].includes(match.status)
        )
          setState({
            kind: "failed",
            message: bn
              ? "আবার পেমেন্ট করার আগে বিল দেখুন।"
              : "Review billing before paying again.",
          });
        else setState({ kind: "pending" });
        return;
      }
      const result = await verifyPayment(businessId, paymentId, valId);
      if (cancelled) return;
      if (!result.ok) {
        setState({ kind: "failed", message: result.message });
        return;
      }
      const outcome = result.data;
      if (outcome?.verified) {
        if (
          !outcome.alreadyVerified &&
          outcome.subscriptionStatus === "active"
        ) {
          if (outcome.subscriptionEffect === "renewed")
            track("subscription_renewed");
          if (outcome.subscriptionEffect === "activated")
            track("subscription_activated");
        }
        setState({ kind: "verified", already: outcome.alreadyVerified });
      } else {
        if (outcome?.verified === false && outcome.reason) {
          track("payment_failed");
          setState({ kind: "failed", message: outcome.reason });
        } else setState({ kind: "pending", reason: outcome?.reason });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [permitted, valid, paymentId, businessId, valId, attempts, bn]);

  if (state.kind === "working") {
    return (
      <p className="py-4 text-center text-sm text-slate-500" role="status">
        {bn ? "পেমেন্ট যাচাই হচ্ছে…" : "Checking your payment…"}
      </p>
    );
  }

  if (state.kind === "verified") {
    return (
      <div className="flex flex-col items-center py-4 text-center">
        <CheckCircle2 className="size-10 text-green-600" aria-hidden="true" />
        <h1 className="mt-3 text-lg font-semibold text-slate-900">
          {bn ? "পেমেন্ট নিশ্চিত হয়েছে" : "Payment confirmed"}
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          {state.already
            ? bn
              ? "এই পেমেন্ট আগেই যাচাই হয়েছে।"
              : "This payment was already verified."
            : bn
              ? "পেমেন্ট যাচাই হয়েছে। বর্তমান সুবিধা জানতে সাবস্ক্রিপশন দেখুন।"
              : "Payment verified. Check Subscription for your current access."}
        </p>
        <Button className="mt-6 w-full" onClick={() => router.push("/account")}>
          {bn ? "অ্যাকাউন্টে যান" : "Go to your account"}
        </Button>
      </div>
    );
  }

  if (state.kind === "pending") {
    return (
      <div className="flex flex-col items-center py-4 text-center">
        <Clock className="size-10 text-amber-500" aria-hidden="true" />
        <h1 className="mt-3 text-lg font-semibold text-slate-900">
          {bn ? "পেমেন্ট প্রক্রিয়াধীন" : "Payment processing"}
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          {bn
            ? "গেটওয়ে এখনও পেমেন্ট নিশ্চিত করেনি। আবার চেষ্টা করার আগে বিলের ইতিহাস দেখুন।"
            : "The gateway has not confirmed this payment yet. Check your billing history before trying again."}
        </p>
        {state.reason ? (
          <div className="mt-3 w-full text-left">
            <Alert
              tone="warning"
              title={bn ? "পেমেন্ট গেটওয়ের বার্তা" : "Gateway note"}
            >
              {state.reason}
            </Alert>
          </div>
        ) : null}
        <Button
          variant="outline"
          className="mt-6 w-full"
          onClick={() => {
            setState({ kind: "working" });
            setAttempts((n) => n + 1);
          }}
        >
          {bn ? "আবার যাচাই করুন" : "Check again"}
        </Button>
        <Link className="jump mt-4" href="/account/billing">
          {bn ? "বিল দেখুন" : "Review billing"}
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center py-4 text-center">
      <XCircle className="size-10 text-red-500" aria-hidden="true" />
      <h1 className="mt-3 text-lg font-semibold text-slate-900">
        {bn ? "পেমেন্ট নিশ্চিত হয়নি" : "Payment not confirmed"}
      </h1>
      <p className="mt-2 text-sm text-slate-600">{state.message}</p>
      <Link
        href="/account/billing"
        className="mt-6 w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
      >
        {bn ? "বিলে ফিরুন" : "Back to billing"}
      </Link>
    </div>
  );
}

export function PaymentSuccessContent({ historyOnly = false }: { historyOnly?: boolean } = {}) {
  return (
    <Suspense fallback={null}>
      <PaymentReference historyOnly={historyOnly} />
    </Suspense>
  );
}

function PaymentReference({ historyOnly }: { historyOnly: boolean }) {
  const params = useSearchParams();
  return <PaymentSuccessInner historyOnly={historyOnly} key={params.toString()} />;
}
