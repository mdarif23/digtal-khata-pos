"use client";
import Link from "next/link";
import { posUrl } from "@/lib/pos-url";
import { useState } from "react";
import { Check, Store, Globe2, Layers3, ArrowRight, AlertTriangle } from "lucide-react";
import { useBn } from "../locale";
import {
  updateBusinessMode,
  type BusinessMode,
  type ChannelAccess,
  type AccessReason,
} from "@/lib/api/account";

export function restriction(reason: AccessReason, bn: boolean) {
  if (!reason) return "";
  const copy = {
    permission: ["Ask the owner for access.", "মালিকের কাছে অনুমতি নিন।"],
    subscription: ["Renew the subscription to make changes.", "পরিবর্তন করতে সাবস্ক্রিপশন নবায়ন করুন।"],
    plan: ["Your plan does not include this feature.", "বর্তমান প্ল্যানে এই সুবিধা নেই।"],
    limit: [
      "Plan limit reached. Review your existing connections.",
      "প্ল্যানের সীমা পূর্ণ হয়েছে। সংযোগগুলো দেখুন।",
    ],
    mode: ["Choose an online mode first.", "আগে অনলাইন বিক্রি চালু করুন।"],
    location: ["Select an assigned stock location first.", "আগে আপনার স্টকের স্থান বাছুন।"],
    paused: ["Temporarily paused by the operator.", "সাময়িকভাবে বন্ধ আছে।"],
  };
  return copy[reason][bn ? 1 : 0];
}
export function ModeReview({
  access,
  onSaved,
  onSaving,
  openPath,
  disabled = false,
}: {
  access: ChannelAccess;
  onSaved: () => Promise<void>;
  openPath?: (path: "stores" | "hosted") => void;
  onSaving?: (saving: boolean) => void;
  disabled?: boolean;
}) {
  const bn = useBn();
  const t = (en: string, bd: string) => (bn ? bd : en);
  const m = access.impact;
  const [choice, select] = useState<{ revision: string; mode: BusinessMode } | null>(null);
  const next = choice?.revision === m.revision ? choice.mode : null;
  const setNext = (mode: BusinessMode | null) => select(mode ? { mode, revision: m.revision } : null);
  const [synced, setSynced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const modes = [
    {
      id: "physical_only",
      icon: Store,
      title: t("Physical shop only", "শুধু দোকান"),
      hint: t("Counter sales and registers", "কাউন্টার বিক্রি ও ক্যাশ রেজিস্টার"),
    },
    {
      id: "online_only",
      icon: Globe2,
      title: t("Online only", "শুধু অনলাইন"),
      hint: t("Web orders without a till", "কাউন্টার ছাড়াই অনলাইন অর্ডার"),
    },
    {
      id: "omnichannel",
      icon: Layers3,
      title: t("Physical + online", "দোকান ও অনলাইন"),
      hint: t("Both channels share stock", "একই স্টকে দুই মাধ্যমে বিক্রি"),
    },
  ] as const;
  const closing = next === "physical_only";
  const counter = next === "online_only";
  const blockers: string[] = [];
  if (closing) {
    for (const s of m.stores)
      blockers.push(t("Disconnect ", "সংযোগ বিচ্ছিন্ন করুন ") + s.name + " (" + s.status + ")");
    for (const s of m.hosted)
      blockers.push(t("Archive ", "আর্কাইভ করুন ") + s.name + " (" + s.status + ")");
    if (m.orders || m.holds || m.unpaid)
      blockers.push(
        t(
          `Resolve online work · ${m.orders} open orders, ${m.holds} holds, ${m.unpaid} unpaid`,
          `অনলাইন কাজ শেষ করুন · ${m.orders} অর্ডার, ${m.holds} হোল্ড, ${m.unpaid} বকেয়া`,
        ),
      );
  }
  if (counter) {
    if (m.shifts) blockers.push(t("Close open shifts", "খোলা শিফট বন্ধ করুন") + " · " + m.shifts);
    if (m.carts) blockers.push(t("Finish held sales", "স্থগিত বিক্রি শেষ করুন") + " · " + m.carts);
    if (m.allocations || m.conflicts)
      blockers.push(
        t("Reconcile offline allocations and sync conflicts", "অফলাইন স্টক ও সিঙ্কের সমস্যা সমাধান করুন") +
          " · " +
          (m.allocations + m.conflicts),
      );
  }
  const checkDevices = counter && m.terminals > 0;
  const locked = disabled || saving || !!access.blocked.mode;
  async function save() {
    if (!next || locked || blockers.length || (checkDevices && !synced)) return;
    setSaving(true);
    onSaving?.(true);
    const result = await updateBusinessMode(access.businessId, next, m.revision, synced);
    setNext(null);
    setError(result.ok ? "" : result.message);
    await onSaved();
    onSaving?.(false);
    setSaving(false);
  }
  return (
    <section
      id="business-mode"
      className="scroll-mt-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-950">{t("Business mode", "বিক্রির ধরন")}</h2>
        <span className="text-xs text-slate-500">
          {t("Applies to all locations", "সব শাখার জন্য প্রযোজ্য")}
        </span>
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        {modes.map(({ id, icon: Icon, title, hint }) => {
          const active = m.mode === id;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              aria-expanded={next === id}
              onClick={() => {
                setNext(id);
                setSynced(false);
                setError("");
              }}
              disabled={locked || active}
              className={`relative rounded-xl border p-4 text-left transition focus-visible:outline-2 focus-visible:outline-indigo-600 ${active ? "border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500" : next === id ? "border-indigo-400 bg-white" : "border-slate-200 hover:border-indigo-400 disabled:opacity-60"}`}
            >
              <div className="flex items-center justify-between gap-1">
                <Icon aria-hidden className={active ? "text-indigo-700" : "text-slate-500"} size={20} />
                {active && (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700">
                    <Check size={14} />
                    {t("Current", "বর্তমান")}
                  </span>
                )}
              </div>
              <div className="mt-3 text-sm font-semibold text-slate-900">{title}</div>
              <div className="mt-1 text-xs leading-5 text-slate-600">{hint}</div>
            </button>
          );
        })}
      </div>
      {access.blocked.mode && (
        <p className="mt-3 text-sm text-amber-800">{restriction(access.blocked.mode, bn)}</p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error}
        </p>
      )}
      {next && (
        <div
          role="region"
          aria-live="polite"
          className="mt-4 space-y-3 rounded-xl bg-slate-50 p-4 text-sm leading-6 text-slate-700"
        >
          <h3 className="flex flex-wrap items-center gap-2 font-semibold text-slate-950">
            {m.name}
            <ArrowRight size={16} />
            {modes.find((o) => o.id === next)?.title}
          </h3>
          <p>
            {closing
              ? t(
                  `New online sales stop. ${m.keys} API keys and ${m.hooks} webhooks will pause until you resume them individually. Stop checkout in WooCommerce separately.`,
                  `অনলাইন বিক্রি বন্ধ হবে। ${m.keys}টি API কী ও ${m.hooks}টি ওয়েবহুক আলাদাভাবে চালু না করা পর্যন্ত বন্ধ থাকবে। WooCommerce চেকআউট আলাদাভাবে বন্ধ করুন।`,
                )
              : counter
                ? t(
                    "New counter sales and register openings will stop. Check your pickup commitments.",
                    "নতুন কাউন্টার বিক্রি ও রেজিস্টার খোলা বন্ধ হবে। পিকআপের অর্ডার দেখুন।",
                  )
                : t(
                    "Counter and online sales will be available. Publishing a website is a separate step.",
                    "কাউন্টার ও অনলাইন বিক্রি চালু হবে। ওয়েবসাইট আলাদাভাবে প্রকাশ করুন।",
                  )}
          </p>
          <p>
            {!closing && !m.sources
              ? counter
                ? t("A new warehouse will be created.", "নতুন গুদাম তৈরি হবে।")
                : t("A store location will be created.", "নতুন দোকান তৈরি হবে।")
              : t("Stock stays at its current locations.", "স্টক বর্তমান শাখায় থাকবে।")}{" "}
            {t("History and subscription stay unchanged.", "ইতিহাস ও সাবস্ক্রিপশন অপরিবর্তিত থাকবে।")}
          </p>
          {closing && (
            <p className="flex flex-wrap gap-3">
              <Link className="underline" href="/account/integrations#api">
                {t("Review keys", "কী দেখুন")}
              </Link>
              <Link className="underline" href="/account/webhooks">
                {t("Review webhooks", "ওয়েবহুক দেখুন")}
              </Link>
            </p>
          )}
          {!counter && !m.registers && (
            <p>
              {t(
                "Set up a counter location and register before the first in-person sale.",
                "কাউন্টার বিক্রির আগে দোকান ও রেজিস্টার সেট করুন।",
              )}
            </p>
          )}
          {!!blockers.length && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-950">
              <p className="flex items-center gap-2 font-medium">
                <AlertTriangle size={16} />
                {t("Resolve before switching", "পরিবর্তনের আগে সমাধান করুন")}
              </p>
              <ul className="ml-5 list-disc">
                {blockers.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
              {closing ? (
                <div className="flex flex-wrap gap-4 underline">
                  {openPath ? (
                    <button type="button" className="underline" onClick={() => openPath("stores")}>
                      {t("Connected stores", "যুক্ত স্টোর")}
                    </button>
                  ) : (
                    <Link href="/account/integrations#stores">{t("Connected stores", "যুক্ত স্টোর")}</Link>
                  )}
                  {openPath ? (
                    <button type="button" className="underline" onClick={() => openPath("hosted")}>
                      {t("Hosted stores", "হোস্টেড স্টোর")}
                    </button>
                  ) : (
                    <Link href="/account/integrations#hosted">{t("Hosted stores", "হোস্টেড স্টোর")}</Link>
                  )}
                  <Link href="/account/orders">{t("Orders", "অর্ডার")}</Link>
                </div>
              ) : (
                <p>
                  {t("Finish these tasks in POS, then refresh.", "POS-এ কাজগুলো শেষ করে রিফ্রেশ করুন।")}{" "}
                  <a
                    className="underline"
                    href={posUrl(access.businessId)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t("Open POS", "POS খুলুন")}
                  </a>
                </p>
              )}
            </div>
          )}
          {checkDevices && (
            <label className="flex gap-2">
              <input type="checkbox" checked={synced} onChange={(e) => setSynced(e.target.checked)} />
              {t(
                `I synced all ${m.terminals} terminals and checked for unsent sales.`,
                `${m.terminals}টি টার্মিনাল সিঙ্ক করে বাকি বিক্রি যাচাই করেছি।`,
              )}
            </label>
          )}
          <div className="flex flex-wrap gap-3">
            <button
              className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-50"
              disabled={locked || !!blockers.length || (checkDevices && !synced)}
              onClick={save}
            >
              {saving ? t("Saving…", "সংরক্ষণ হচ্ছে…") : t("Confirm change", "পরিবর্তন নিশ্চিত করুন")}
            </button>
            <button disabled={saving} onClick={() => setNext(null)}>
              {t("Cancel", "বাতিল")}
            </button>
            <button
              disabled={locked}
              onClick={() => {
                setNext(null);
                void onSaved();
              }}
            >
              {t("Refresh review", "আবার যাচাই করুন")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
