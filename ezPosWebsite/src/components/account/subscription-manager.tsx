"use client";
import { useBn } from "../locale";
import { accountText as tr } from "@/lib/account-text";
import { scheduleLoad } from "@/lib/schedule-load";

import Link from "next/link";
import { catalog, matchesIntent } from "@/lib/catalog";
import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { fetchSubscription } from "@/lib/api/account";
import {
  changePlan,
  cancelSubscription,
  fetchOpenSubscription,
  fetchPublicPlans,
  reactivateSubscription,
  renewSubscription,
  type OpenSubscription,
  type PublicPlan,
} from "@/lib/api/portal";

interface SubscriptionDetail {
  subscription: {
    status: string;
    accessMode: "full" | "read_only";
    trial: boolean;
    currentPeriodEnd: string | null;
    graceEndsAt?: string | null;
  };
  plan: {
    id: number;
    name: string;
    slug: string;
    limits: Record<string, number> | null;
    features: Record<string, boolean> | null;
  } | null;
  usage: { users: number; locations: number; products: number };
  events?:
    | {
        id: number;
        eventType: string;
        fromStatus: string | null;
        toStatus: string | null;
        actorType: string;
        createdAt: string;
      }[]
    | undefined;
}

function eventLabel(eventType: string): string {
  return eventType
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function SubscriptionManager() {
  const bn = useBn();
  const { businessId, business } = useActiveBusiness();
  const [payload, setPayload] = useState<SubscriptionDetail | null>(null);
  const [openSub, setOpenSub] = useState<OpenSubscription | null>(null);
  const [plans, setPlans] = useState<PublicPlan[]>([]);
  const [failed, fail] = useState(false);
  const [preferred, prefer] = useState<number | null>(null);
  const [yearly, setYearly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(
    null,
  );
  const [confirmCancel, setConfirmCancel] = useState(false);

  const reload = useCallback(async () => {
    if (!businessId) return;
    const [subRes, plansRes, openRes] = await Promise.all([
      fetchSubscription(businessId),
      fetchPublicPlans(),
      fetchOpenSubscription(businessId),
    ]);
    if (subRes.ok && subRes.data) setPayload(subRes.data);
    fail(!subRes.ok || !subRes.data || !openRes.ok);
    if (!openRes.ok) return;
    const available = catalog(plansRes.data ?? []).paid;
    const intent = localStorage.getItem("ez-plan"),
      selected = available.find((p) => matchesIntent(p, intent));
    prefer(selected?.id ?? null);
    if (plansRes.ok && intent && !selected)
      setMessage({
        text: "Your selection or its price is no longer confirmed. Review current plans.",
        ok: false,
      });
    setYearly((selected ?? available[0])?.interval === "yearly");
    setPlans(available);
    setOpenSub(openRes.ok ? (openRes.data ?? null) : null);
  }, [businessId]);

  useEffect(() => {
    return scheduleLoad(() => reload());
  }, [reload]);

  const currentPlanId = payload?.plan?.id ?? null;
  const scheduledPlanId = openSub?.pendingPlanId ?? null;

  async function act(action: () => Promise<{ ok: boolean; message: string }>) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await action();
      setMessage({ text: result.message, ok: result.ok });
      if (result.ok) await reload();
    } finally {
      setBusy(false);
    }
  }

  if (!businessId) {
    return (
      <p className="text-sm text-slate-500">
        {bn
          ? "সাবস্ক্রিপশন পরিচালনার জন্য আগে ব্যবসা যোগ করুন।"
          : "Create a business first to manage a subscription."}
      </p>
    );
  }
  if (failed)
    return (
      <div>
        <h1 className="text-2xl font-semibold">
          {bn ? "সাবস্ক্রিপশন" : "Subscription"}
        </h1>
        <p role="alert">
          {bn ? "সাবস্ক্রিপশনের তথ্য পাওয়া যায়নি।" : "Subscription unavailable."}{" "}
          <button
            className="min-h-11 font-medium text-indigo-700 underline"
            onClick={reload}
          >
            {bn ? "আবার চেষ্টা করুন" : "Retry"}
          </button>
        </p>
      </div>
    );
  if (!payload) {
    return (
      <p className="py-12 text-center text-sm text-slate-500" role="status">
        {bn ? "সাবস্ক্রিপশন লোড হচ্ছে…" : "Loading your subscription…"}
      </p>
    );
  }

  const { subscription, plan, events = [] } = payload;
  const isCanceled =
    subscription.status === "canceled" || subscription.status === "expired";
  const onTrial =
    subscription.trial &&
    subscription.status === "trialing" &&
    subscription.accessMode === "full";
  const lapsed = subscription.accessMode === "read_only";

  const visiblePlans = plans.filter((p) =>
    yearly ? p.interval === "yearly" : p.interval === "monthly",
  );

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {bn ? "সাবস্ক্রিপশন" : tr(bn, "Subscription")}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {onTrial
            ? tr(bn, "Changing trial plans keeps your trial end date.")
            : lapsed
              ? tr(
                  bn,
                  "Read-only access. Review your invoice in Billing after selecting a plan.",
                )
              : tr(
                  bn,
                  "Paid upgrades are prorated. Downgrades apply at period end.",
                )}{" "}
          <Link href="/account/billing" className="jump">
            {bn ? "বিল →" : "Billing →"}
          </Link>
        </p>
      </div>

      {openSub?.cancelAtPeriodEnd && !isCanceled && (
        <p role="status" className="rounded-xl bg-amber-50 p-4 text-amber-900">
          {bn
            ? "এই মেয়াদ শেষে সাবস্ক্রিপশন বাতিল হবে। চালিয়ে যেতে আগে আবার চালু করুন।"
            : "Cancellation is scheduled for the end of this period. Reactivate before requesting a renewal."}
        </p>
      )}
      {subscription.status === "past_due" &&
        !lapsed &&
        subscription.graceEndsAt && (
          <p
            role="status"
            className="rounded-xl bg-amber-50 p-4 text-amber-900"
          >
            {bn
              ? "বিল বকেয়া। পরিশোধের অতিরিক্ত সময় শেষ হবে "
              : "Payment overdue. Grace period ends "}
            {new Date(subscription.graceEndsAt).toLocaleDateString(
              bn ? "bn-BD" : "en-GB",
              { timeZone: "Asia/Dhaka" },
            )}
          </p>
        )}
      {message ? (
        <Alert
          tone={message.ok ? "info" : "warning"}
          title={message.ok ? tr(bn, "Done") : tr(bn, "Action failed")}
        >
          {tr(bn, message.text)}
        </Alert>
      ) : null}

      {/* Current plan card */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-indigo-600">
              {bn ? "বর্তমান প্ল্যান" : "Current plan"}
            </p>
            <p className="mt-1 text-xl font-semibold text-slate-900">
              {plan?.name ?? tr(bn, "No plan")}
            </p>
            <p className="mt-1 text-sm text-slate-500">
              {tr(bn, subscription.status)}
              {subscription.currentPeriodEnd
                ? bn
                  ? ` · ${isCanceled ? "মেয়াদ শেষ " : "মেয়াদ শেষ হবে "}${new Date(subscription.currentPeriodEnd).toLocaleDateString("bn-BD")}`
                  : ` · ${isCanceled ? "period ended" : "period ends"} ${new Date(subscription.currentPeriodEnd).toLocaleDateString("en-GB")}`
                : ""}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {(!openSub?.cancelAtPeriodEnd || isCanceled) &&
              plans.some(
                (p) => p.id === currentPlanId && p.currency === "BDT",
              ) && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      if (
                        !window.confirm(
                          bn
                            ? business?.businessName +
                                " এর জন্য নবায়নের ইনভয়েস চান?"
                            : "Request a renewal invoice for " +
                                business?.businessName +
                                "?",
                        )
                      )
                        return {
                          ok: false,
                          message: tr(bn, "No invoice requested."),
                        };
                      const r = await renewSubscription(businessId);
                      return { ok: r.ok, message: r.message };
                    })
                  }
                >
                  {bn ? "নবায়নের ইনভয়েস চান" : "Request renewal invoice"}
                </Button>
              )}
            {openSub?.cancelAtPeriodEnd && !isCanceled ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    const r = await reactivateSubscription(businessId);
                    return { ok: r.ok, message: r.message };
                  })
                }
              >
                {bn ? "আবার চালু করুন" : "Reactivate"}
              </Button>
            ) : null}
            {isCanceled || subscription.status === "none" ? null : (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setConfirmCancel(true)}
              >
                {openSub?.cancelAtPeriodEnd
                  ? bn
                    ? "এখনই বন্ধ করার বিকল্প"
                    : "End access early"
                  : bn
                    ? "বাতিল করুন"
                    : "Cancel"}
              </Button>
            )}
          </div>
        </div>

        {confirmCancel ? (
          <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <p className="font-medium">
              {business?.businessName} ·{" "}
              {bn ? "এই সাবস্ক্রিপশন বাতিল করবেন?" : "Cancel this subscription?"}
            </p>
            <p className="mt-1">
              {bn
                ? "মেয়াদ শেষে বাতিল করলে ততদিন পূর্ণ সুবিধা পাবেন। এখনই বাতিল করলে সঙ্গে সঙ্গে শুধু দেখার অনুমতি থাকবে। বাতিলের আগে টাকা ফেরতের নীতি পড়ুন।"
                : "Cancel at period end keeps full access until the period ends. Immediate cancellation switches to read-only right away. Review the refund policy before canceling."}
            </p>
            <Link
              className="inline-flex items-center min-h-11 font-semibold underline"
              href="/refund-policy"
            >
              {bn ? "টাকা ফেরত নীতি" : "Refund policy"}
            </Link>
            <div className="mt-3 flex flex-wrap gap-2">
              {!openSub?.cancelAtPeriodEnd && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setConfirmCancel(false);
                    void act(async () => {
                      const r = await cancelSubscription(businessId, false);
                      return { ok: r.ok, message: r.message };
                    });
                  }}
                >
                  {bn ? "মেয়াদ শেষে বাতিল করুন" : "Cancel at period end"}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setConfirmCancel(false);
                  void act(async () => {
                    const r = await cancelSubscription(businessId, true);
                    return { ok: r.ok, message: r.message };
                  });
                }}
              >
                {bn ? "এখনই বাতিল করুন" : "Cancel immediately"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setConfirmCancel(false)}
              >
                {openSub?.cancelAtPeriodEnd
                  ? bn
                    ? "বর্তমান সময়সূচি রাখুন"
                    : "Keep scheduled date"
                  : bn
                    ? "সাবস্ক্রিপশন রাখুন"
                    : "Keep subscription"}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Plan grid */}
      <div>
        <div className="flex flex-wrap gap-2 items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-900">
            {onTrial ? tr(bn, "Choose your plan") : tr(bn, "Change plan")}
          </h2>
          {new Set(plans.map((p) => p.interval)).size > 1 && (
            <div className="flex items-center gap-2 text-sm">
              <button
                type="button"
                className={
                  yearly
                    ? "text-slate-500 hover:text-slate-700"
                    : "font-semibold text-indigo-700"
                }
                aria-pressed={!yearly}
                onClick={() => setYearly(false)}
              >
                {bn ? "মাসিক" : "Monthly"}
              </button>
              <span className="text-slate-300">|</span>
              <button
                type="button"
                className={
                  yearly
                    ? "font-semibold text-indigo-700"
                    : "text-slate-500 hover:text-slate-700"
                }
                aria-pressed={yearly}
                onClick={() => setYearly(true)}
              >
                {bn ? "বার্ষিক" : "Yearly"}
              </button>
            </div>
          )}
        </div>
        {visiblePlans.length === 0 ? (
          <p className="mt-4 text-sm text-slate-500">
            {bn ? "প্ল্যান লোড হয়নি।" : "No plans loaded."}{" "}
            <button onClick={reload}>{bn ? "আবার চেষ্টা করুন" : "Retry"}</button>{" "}
            · <Link href="/contact">{bn ? "সহায়তা নিন" : "Get help"}</Link>
          </p>
        ) : (
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {visiblePlans.map((p) => {
              const isCurrent = !isCanceled && p.id === currentPlanId;
              const isScheduled = p.id === scheduledPlanId;
              return (
                <div
                  key={p.id}
                  className={
                    isCurrent
                      ? "rounded-2xl border-2 border-indigo-600 bg-white p-5 shadow-sm"
                      : "rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
                  }
                >
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-slate-900">
                      {p.name}
                      {preferred === p.id ? tr(bn, " · Selected") : ""}
                    </h3>
                    {p.isPopular ? (
                      <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700">
                        {bn ? "জনপ্রিয়" : "Popular"}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
                    {p.currency} {p.price.toLocaleString()}
                  </p>
                  <p className="text-xs text-slate-500">
                    {bn ? "প্রতি" : "per"}{" "}
                    {p.interval === "yearly" ? tr(bn, "year") : tr(bn, "month")}
                  </p>
                  {p.description ? (
                    <p className="mt-2 text-xs leading-5 text-slate-600">
                      {p.description}
                    </p>
                  ) : null}
                  <ul className="mt-3 space-y-1 text-xs text-slate-600">
                    {p.limits?.maxUsers !== undefined ? (
                      <li>
                        {bn ? "সর্বোচ্চ" : "Up to"} {p.limits.maxUsers}{" "}
                        {bn ? "জন ব্যবহারকারী" : "users"}
                      </li>
                    ) : (
                      <li>
                        {bn
                          ? "ব্যবহারকারীর সীমা উল্লেখ নেই"
                          : "User limit unspecified"}
                      </li>
                    )}
                    {p.limits?.maxLocations !== undefined ? (
                      <li>
                        {p.limits.maxLocations} {bn ? "টি শাখা" : "location"}
                        {bn || p.limits.maxLocations === 1 ? "" : "s"}
                      </li>
                    ) : (
                      <li>
                        {bn
                          ? "শাখার সীমা উল্লেখ নেই"
                          : "Location limit unspecified"}
                      </li>
                    )}
                    {p.features?.advancedReports ? (
                      <li>{bn ? "উন্নত রিপোর্ট" : "Advanced reports"}</li>
                    ) : null}
                    {p.features?.multiLocation ? (
                      <li>{bn ? "একাধিক শাখা" : "Multi-location"}</li>
                    ) : null}
                  </ul>
                  <div className="mt-4">
                    {isCurrent ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="w-full"
                        disabled
                      >
                        {bn ? "বর্তমান প্ল্যান" : "Current plan"}
                      </Button>
                    ) : isScheduled ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="w-full"
                        disabled
                      >
                        {bn
                          ? "মেয়াদ শেষে কার্যকর হবে"
                          : "Scheduled for period end"}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        className="w-full"
                        disabled={
                          busy ||
                          p.currency !== "BDT" ||
                          subscription.status === "suspended" ||
                          subscription.status === "past_due"
                        }
                        onClick={() =>
                          act(async () => {
                            if (
                              !window.confirm(
                                bn
                                  ? `${business?.businessName} এর প্ল্যান বদলে ${p.name} · ${p.currency} ${p.price} ${p.interval === "yearly" ? "বার্ষিক" : "মাসিক"} করবেন?`
                                  : "Change " +
                                      business?.businessName +
                                      " to " +
                                      p.name +
                                      " · " +
                                      p.currency +
                                      " " +
                                      p.price +
                                      " " +
                                      p.interval +
                                      "?",
                              )
                            )
                              return {
                                ok: false,
                                message: tr(bn, "No change made."),
                              };
                            const r = await changePlan(businessId, p.id, {
                              price: p.price,
                              currency: p.currency,
                              interval: p.interval,
                            });
                            if (r.ok) localStorage.removeItem("ez-plan");
                            return { ok: r.ok, message: r.message };
                          })
                        }
                      >
                        {p.currency !== "BDT"
                          ? tr(bn, "Contact support")
                          : subscription.status === "trialing"
                            ? tr(bn, "Switch to this plan")
                            : Number(p.price) > (openSub?.planPrice ?? 0)
                              ? tr(bn, "Upgrade")
                              : tr(bn, "Switch")}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* History */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">
          {bn ? "ইতিহাস" : "History"}
        </h2>
        {events.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">
            {bn
              ? "এখনও সাবস্ক্রিপশনের কোনো কার্যক্রম নেই।"
              : "No subscription activity yet."}
          </p>
        ) : (
          <ol className="mt-4 space-y-3">
            {events.slice(0, 12).map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-baseline justify-between gap-2 text-sm"
              >
                <span className="font-medium text-slate-700">
                  {tr(bn, eventLabel(event.eventType))}
                </span>
                <span className="text-xs text-slate-600">
                  {new Date(event.createdAt).toLocaleString(
                    bn ? "bn-BD" : "en-GB",
                  )}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
