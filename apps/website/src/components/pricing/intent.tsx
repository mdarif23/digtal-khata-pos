"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { fetchPublicPlans } from "@/lib/api/portal";
import { matchesIntent, catalog } from "@/lib/catalog";
import { useBn } from "../locale";
export function Intent() {
  const bn = useBn(),
    [text, show] = useState("");
  useEffect(() => {
    const intent = localStorage.getItem("ez-plan");
    if (!intent) return;
    let stopped = false;
    void fetchPublicPlans().then((r) => {
      const plan = catalog(r.data ?? []).paid.find((p) =>
        matchesIntent(p, intent),
      );
      if (!stopped)
        show(
          plan
            ? [
                plan.name,
                plan.currency,
                plan.price.toLocaleString(bn ? "bn-BD" : "en-BD"),
                plan.interval === "monthly"
                  ? bn
                    ? "মাসিক"
                    : "monthly"
                  : bn
                    ? "বার্ষিক"
                    : "yearly",
              ].join(" · ")
            : bn
              ? "প্ল্যান আবার যাচাই করুন"
              : "Check current availability and price",
        );
    });
    return () => {
      stopped = true;
    };
  }, [bn]);
  return text ? (
    <aside className="my-4 rounded-xl bg-indigo-50 p-4 text-sm text-indigo-950">
      <b>
        {bn ? "পছন্দের প্ল্যান" : "Plan preference"} · {text}
      </b>
      <p>
        {bn
          ? "ব্যবসা বেছে নিশ্চিত করুন। এখন চার্জ হবে না।"
          : "Review under Subscription for the chosen business. No automatic change or charge."}
      </p>
      <Link className="underline" href="/pricing">
        {bn ? "বদলান" : "Compare"}
      </Link>{" "}
      ·{" "}
      <button
        onClick={() => {
          localStorage.removeItem("ez-plan");
          show("");
        }}
      >
        {bn ? "মুছুন" : "Clear"}
      </button>
    </aside>
  ) : null;
}
