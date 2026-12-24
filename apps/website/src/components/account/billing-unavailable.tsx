"use client";
import { useBn } from "../locale";
import Link from "next/link";

export function BillingUnavailable() {
  const bn = useBn();
  return (
    <div
      role="alert"
      className="rounded-lg bg-amber-50 text-amber-950 p-4 text-sm"
    >
      <p>
        {bn
          ? "বিলের সম্পূর্ণ তথ্য পাওয়া যায়নি। আবার পেমেন্ট করার আগে লেনদেন যাচাই করুন।"
          : "Billing history is incomplete. Check your transactions before trying another payment."}
      </p>
      <div className="flex flex-wrap gap-4 mt-2 items-center font-semibold underline">
        <button
          type="button"
          className="min-h-10"
          onClick={() => location.reload()}
        >
          {bn ? "আবার চেষ্টা করুন" : "Retry billing"}
        </button>
        <Link href="/account/support">
          {bn ? "সহায়তা নিন" : "Contact support"}
        </Link>
      </div>
    </div>
  );
}
