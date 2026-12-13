"use client";
import { useExperience } from "./experience";

import { useCart, type CartItem } from "./cart-context";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatPrice } from "@/lib/format";

interface VerifyPaymentResult {
  status: string;
  paid: boolean;
  invoiceNumber: string;
  amount: number;
  message: string;
}

export function PaymentReturn({
  storefrontId,
  saleId,
  valId,
  outcome,
}: {
  storefrontId: number;
  saleId: number | null;
  valId: string | null;
  outcome: string | null;
}) {
  const { bn } = useExperience();
  const { items, ready, addItem } = useCart();
  const key = "payment-cart-" + storefrontId;
  const [backup, setBackup] = useState<CartItem[]>([]);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || "null");
      if (saleId && saved?.saleId === saleId && Array.isArray(saved.items)) setBackup(saved.items);
    } catch {}
  }, [saleId, key]);
  const [state, setState] = useState<
    | { kind: "pending" }
    | { kind: "result"; result: VerifyPaymentResult }
    | { kind: "error"; message: string }
  >({ kind: "pending" });

  useEffect(() => {
    if (outcome === "fail" || outcome === "cancel") {
      setState({
        kind: "error",
        message:
          outcome === "cancel"
            ? "Payment was cancelled. An unpaid order expires when its stock hold ends."
            : "Payment failed. Check order tracking before placing another order.",
      });
      return;
    }
    if (saleId === null || !valId) {
      setState({ kind: "error", message: "Missing payment details in the link." });
      return;
    }
    void (async () => {
      try {
        const res = await fetch("/api/pay/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ storefrontId, saleId, valId }),
        });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          message?: string;
          data?: VerifyPaymentResult;
        } | null;
        if (res.ok && body?.ok && body.data) {
          if (body.data.paid) {
            try {
              sessionStorage.removeItem(key);
            } catch {}
          }
          setState({ kind: "result", result: body.data });
        } else {
          setState({ kind: "error", message: body?.message ?? "Verification failed." });
        }
      } catch {
        setState({ kind: "error", message: "We could not reach the store. Try again." });
      }
    })();
  }, [outcome, saleId, valId, storefrontId, key]);

  return (
    <div className="mx-auto max-w-md px-4 py-16 text-center">
      {ready &&
        !items.length &&
        backup.length > 0 &&
        state.kind === "error" &&
        ["fail", "cancel"].includes(outcome ?? "") && (
          <p>
            {bn ? "আবার অর্ডারের আগে পেমেন্ট যাচাই করুন।" : "Check your payment before reordering."}{" "}
            <button
              className="underline"
              onClick={() => {
                backup.forEach(addItem);
                setBackup([]);
                try {
                  sessionStorage.removeItem(key);
                } catch {}
              }}
            >
              {bn ? "কার্ট ফিরিয়ে আনুন" : "Restore cart"}
            </button>
          </p>
        )}
      {state.kind === "pending" ? (
        <p className="text-sm opacity-70" role="status">
          {bn ? "পেমেন্ট যাচাই হচ্ছে…" : "Verifying your payment…"}
        </p>
      ) : null}

      {state.kind === "result" && state.result.paid ? (
        <div className="sf-card p-8">
          <p className="text-3xl">✅</p>
          <h1 className="mt-2 text-xl font-bold">{bn ? "পেমেন্ট সফল" : "Payment successful"}</h1>
          <p className="mt-2 text-sm opacity-75">
            Order <span className="font-mono font-semibold">{state.result.invoiceNumber}</span> is
            confirmed — {formatPrice(state.result.amount)} paid.
          </p>
          <Link href="/account" className="sf-btn mt-6 inline-flex">
            {bn ? "আপনার অর্ডার দেখুন" : "View your orders"}
          </Link>
        </div>
      ) : null}

      {state.kind === "result" && !state.result.paid ? (
        <div className="sf-card p-8">
          <p className="text-3xl">⚠️</p>
          <h1 className="mt-2 text-xl font-bold">
            {state.result.status === "cancelled"
              ? "Check payment with the store"
              : bn
                ? "পেমেন্ট অসম্পূর্ণ"
                : "Payment not completed"}
          </h1>
          <p className="mt-2 text-sm opacity-75">{state.result.message}</p>
          <Link href="/orders/track" className="sf-btn mt-6 inline-flex">
            {bn ? "অর্ডার ট্র্যাক করুন" : "Track your order"}
          </Link>
        </div>
      ) : null}

      {state.kind === "error" ? (
        <div className="sf-card p-8">
          <p className="text-3xl">⚠️</p>
          <h1 className="mt-2 text-xl font-bold">{bn ? "পেমেন্টের অবস্থা" : "Payment status"}</h1>
          <p className="mt-2 text-sm opacity-75">{state.message}</p>
          <Link href="/orders/track" className="sf-btn mt-6 inline-flex">
            {bn ? "অর্ডার ট্র্যাক করুন" : "Track your order"}
          </Link>
        </div>
      ) : null}
    </div>
  );
}
