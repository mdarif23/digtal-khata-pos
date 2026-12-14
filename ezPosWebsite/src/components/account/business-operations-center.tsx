"use client";
import { ModeReview } from "./mode-review";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, CircleDashed } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import {
  fetchBusinessOperations,
  type BusinessOperationsSnapshot,
} from "@/lib/api/account";

type Operations = BusinessOperationsSnapshot;

function ReadinessRow({
  done,
  label,
  hint,
}: {
  done: boolean;
  label: string;
  hint: string;
}) {
  return (
    <li className="flex items-start gap-2.5">
      {done ? (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-green-600" />
      ) : (
        <CircleDashed className="mt-0.5 size-4 shrink-0 text-slate-400" />
      )}
      <div className="min-w-0">
        <p className="text-sm text-slate-900">{label}</p>
        <p className="text-xs text-slate-500">{hint}</p>
      </div>
    </li>
  );
}

export function BusinessOperationsCenter() {
  const bn = useBn();
  const { businessId } = useActiveBusiness();

  const [operations, setOperations] = useState<Operations | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    if (!businessId) return;
    const result = await fetchBusinessOperations(businessId);
    setOperations(result.ok && result.data ? result.data.operations : null);
    setLoading(false);
  }, [businessId]);

  useEffect(() => {
    if (!businessId) return;
    return scheduleLoad(() => reload());
  }, [businessId, reload]);

  if (!businessId) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
        {bn
          ? "এখনও ব্যবসা যোগ করেননি।"
          : "No business yet — create one from the"}{" "}
        <Link
          href="/dashboard"
          className="font-medium text-indigo-700 hover:underline"
        >
          {bn ? "ড্যাশবোর্ড" : "dashboard"}
        </Link>{" "}
        {bn ? "থেকে যোগ করুন।" : "first."}
      </div>
    );
  }

  if (loading) {
    return (
      <p className="py-12 text-center text-sm text-slate-500" role="status">
        {bn ? "ব্যবসার তথ্য লোড হচ্ছে…" : "Loading your business operations…"}
      </p>
    );
  }

  if (!operations || operations.channels?.businessId !== businessId) {
    return (
      <Alert
        tone="warning"
        title={
          bn ? "ব্যবসার তথ্য পাওয়া যায়নি" : "Could not load business operations"
        }
      >
        {bn
          ? "সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।"
          : "Check your connection and try again."}
        <button className="ml-2 underline" onClick={reload}>{bn?"আবার চেষ্টা করুন":"Retry"}</button>
      </Alert>
    );
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {bn ? "ব্যবসা পরিচালনা" : "Business Operations"}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "কীভাবে বিক্রি করবেন বেছে নিন। তথ্য না হারিয়ে যেকোনো সময় বিক্রির ধরন বদলাতে পারবেন।"
            : "Review open work and channel access before changing how you sell."}
        </p>
      </div>

      <ModeReview key={businessId} access={operations.channels} onSaved={reload}/>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900">
            {bn ? "দোকানের সেটআপ" : "Physical store setup"}
          </h2>
          <ul className="mt-4 space-y-3">
            <ReadinessRow
              done={operations.readiness.stockSourceReady}
              label={bn ? "স্টকের শাখা" : "Stock location"}
              hint={
                bn
                  ? operations.counts.activeLocations.toLocaleString("bn-BD") +
                    "টি সক্রিয় শাখা থেকে অর্ডার পাঠানো যায়"
                  : `${operations.counts.activeLocations} active location${operations.counts.activeLocations === 1 ? "" : "s"} — every channel fulfills from a location`
              }
            />
            <ReadinessRow
              done={operations.readiness.registerReady}
              label={bn ? "ক্যাশ রেজিস্টার সেট করা হয়েছে" : "Register configured"}
              hint={
                bn
                  ? operations.counts.activeRegisters.toLocaleString("bn-BD") +
                    "টি সক্রিয় ক্যাশ রেজিস্টার"
                  : `${operations.counts.activeRegisters} active register${operations.counts.activeRegisters === 1 ? "" : "s"} — counter sales and drawer sessions`
              }
            />
          </ul>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900">
            {bn ? "অনলাইন বিক্রির সেটআপ" : "Online selling setup"}
          </h2>
          <ul className="mt-4 space-y-3">
            <ReadinessRow
              done={operations.readiness.catalogReady}
              label={bn ? "পণ্যের তালিকা" : "Product catalog"}
              hint={
                bn
                  ? operations.counts.products.toLocaleString("bn-BD") +
                    "টি পণ্য তালিকায় আছে"
                  : `${operations.counts.products} product${operations.counts.products === 1 ? "" : "s"} in the catalog`
              }
            />
            <ReadinessRow
              done={operations.readiness.onlineChannelConnected}
              label={bn ? "বিক্রয় মাধ্যম যুক্ত হয়েছে" : "Channel connected"}
              hint={
                bn
                  ? "স্টোর "+operations.counts.connectedChannels+" · চালু কী "+operations.channels.impact.keys+" · প্রকাশিত সাইট "+operations.channels.impact.hosted.filter(s=>s.status==="published").length
                  : "Store connections "+operations.counts.connectedChannels+" · Enabled keys "+operations.channels.impact.keys+" · Published sites "+operations.channels.impact.hosted.filter(s=>s.status==="published").length
              }
            />
            <ReadinessRow
              done={operations.readiness.hostedStorefrontCreated}
              label={bn ? "হোস্ট করা অনলাইন স্টোর" : "Hosted storefront"}
              hint={
                bn
                  ? operations.counts.hostedStorefronts.toLocaleString(
                      "bn-BD",
                    ) + "টি অনলাইন স্টোর তৈরি হয়েছে"
                  : `${operations.counts.hostedStorefronts} storefront${operations.counts.hostedStorefronts === 1 ? "" : "s"} created (plan permitting)`
              }
            />
          </ul>
        </div>
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">
          {bn ? "অন্যান্য সেটআপ" : "Related setup"}
        </h2>
        <div className="mt-3 flex flex-wrap gap-4 text-sm">
          <Link
            href="/account/integrations"
            className="font-medium text-indigo-700 hover:underline"
          >
            {bn ? "বিক্রয় মাধ্যম ও ইন্টিগ্রেশন" : "Channels & integrations"}
          </Link>
          <Link
            href="/account/online-store"
            className="font-medium text-indigo-700 hover:underline"
          >
            {bn ? "হোস্ট করা অনলাইন স্টোর" : "Hosted storefront"}
          </Link>
          <Link
            href="/account/subscription"
            className="font-medium text-indigo-700 hover:underline"
          >
            {bn ? "সাবস্ক্রিপশন ও প্ল্যানের সীমা" : "Subscription & plan limits"}
          </Link>
        </div>
      </div>
    </div>
  );
}
