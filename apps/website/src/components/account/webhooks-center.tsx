"use client";
import { PdfLink } from "../document-link";
import { useState, useEffect, useRef, useCallback } from "react";
import {
  Activity,
  BookOpen,
  Plus,
  RefreshCw,
  Webhook,
  ArrowUpRight,
  CheckCircle2,
  TriangleAlert,
  Clock3,
} from "lucide-react";
import { useBn } from "../locale";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { scheduleLoad } from "@/lib/schedule-load";
import { restriction } from "./mode-review";
import { fetchBusinessOperations, type ChannelAccess } from "@/lib/api/account";
import {
  fetchWebhookEndpoints,
  deleteWebhookEndpoint,
  fetchWebhookDeliveries,
  hookPost,
  type WebhookEndpoint,
  type WebhookDelivery,
  type ApiResult,
} from "@/lib/api/webhooks";
import { catalog } from "@/lib/webhook-catalog";
import { HookSetup } from "./webhook-setup";
import { Performance } from "./webhook-performance";
import { HookHistory } from "./webhook-history";
import { action, primary, panel, input, webhookLabel } from "./webhook-styles";

export function WebhooksCenter() {
  const { businessId } = useActiveBusiness(),
    bn = useBn();
  return businessId ? (
    <Dashboard key={businessId} id={businessId} />
  ) : (
    <p>{bn ? "আগে ব্যবসা যোগ করুন।" : "Choose a business to get started."}</p>
  );
}
function Dashboard({ id }: { id: number }) {
  const bn = useBn(),
    t = (en: string, bd: string) => (bn ? bd : en);
  const [access, setAccess] = useState<ChannelAccess>(),
    [rows, setRows] = useState<WebhookEndpoint[]>([]),
    [selected, pick] = useState<number>(),
    [archive, setArchive] = useState(false);
  const [scope, byScope] = useState("");
  const [filter, search] = useState(""),
    [setup, open] = useState<"new" | "edit">(),
    [busy, lock] = useState(false),
    [notice, tell] = useState(""),
    [error, fail] = useState(""),
    [refreshId, stamp] = useState(0);
  const [asOf, updateClock] = useState(0);
  const [hours, overlap] = useState(24);
  const secretPanel = useRef<HTMLElement>(null);
  const [secret, reveal] = useState(""),
    [deliveries, history] = useState<WebhookDelivery[]>([]),
    [historyError, missing] = useState(false),
    [topic, choose] = useState("");
  const [tab, view] = useState("endpoints"),
    version = useRef(0),
    refreshing = useRef(false);
  const reload = useCallback(
    async (target?: number) => {
      const seq = ++version.current;
      refreshing.current = true;
      try {
        const info = await fetchBusinessOperations(id);
        if (seq !== version.current) return;
        const rights = info.data?.operations?.channels;
        if (!info.ok || rights?.businessId !== id || rights.blocked.webhooks === "permission") {
          setAccess(undefined);
          reveal("");
          setRows([]);
          history([]);
          open(undefined);
          fail(info.ok ? restriction("permission", bn) : info.message);
          return;
        }
        const result = await fetchWebhookEndpoints(id, archive);
        if (seq !== version.current) return;
        setAccess(rights);
        if (!result.ok || !result.data) {
          fail(result.message);
          setRows([]);
          history([]);
          if ([401, 403].includes(result.status)) reveal("");
          return;
        }
        const needsReview = new URLSearchParams(window.location.search).get("review") === "failures";
        const next =
          result.data.find((e) => e.id === target) ??
          (needsReview ? result.data.find((e) => e.incident || e.counts.failed) : undefined) ??
          result.data[0];
        setRows(result.data);
        pick(next?.id);
        fail("");
        updateClock(Date.now());
        stamp(seq);
        if (next && rights.webhookAccess?.includes("history")) {
          const list = await fetchWebhookDeliveries(id, next.id);
          if (seq !== version.current) return;
          missing(!list.ok);
          history(list.data ?? []);
          if (list.status === 401 || list.status === 403) reveal("");
        } else history([]);
      } finally {
        if (seq === version.current) refreshing.current = false;
      }
    },
    [id, archive, bn],
  );
  useEffect(() => scheduleLoad(() => reload()), [reload]);
  useEffect(() => {
    if (!secret) return;
    secretPanel.current?.focus();
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [secret]);
  const current = rows.find((e) => e.id === selected);
  const pending = deliveries.some((x) => x.status === "pending");
  useEffect(() => {
    const clear = () => reveal("");
    const poll = () => {
      if (!busy && !setup && !secret && !document.hidden && !refreshing.current) void reload(selected);
    };
    const timer = setInterval(poll, pending ? 5000 : 30000);
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [busy, setup, secret, selected, reload, pending]);
  const can = (p: string) => !!access?.webhookAccess?.includes(p);
  const block = access?.blocked.webhooks;
  const locked = busy || !!secret || !!error;
  const writable = !locked && !archive && (!block || block === "limit");
  const active = rows.filter((e) => e.status === "active").length;
  const sum = (key: "delivered" | "failed" | "pending") => rows.reduce((s, r) => s + r.counts[key], 0);
  const good = sum("delivered"),
    bad = sum("failed");
  async function run(call: () => Promise<ApiResult<unknown>>, target = selected) {
    if (busy) return;
    lock(true);
    tell("");
    version.current++;
    try {
      const result = await call();
      const data = result.data as { id?: number; secret?: string } | undefined;
      if (result.ok) {
        open(undefined);
        if (data?.secret) reveal(data.secret);
      }
      tell(result.ok && bn ? "অনুরোধ গ্রহণ করা হয়েছে। নিচের অবস্থা দেখুন।" : result.message);
      await reload(result.ok && data?.id ? data.id : target);
    } finally {
      lock(false);
    }
  }
  const matches = rows.filter(
    (e) =>
      (!scope ||
        scope ===
          (e.integrationId
            ? "site" + e.integrationId
            : e.locationId
              ? "branch" + e.locationId
              : "all")) &&
      [e.name, e.url, e.status, ...e.events]
        .join(" ")
        .toLowerCase()
        .includes(filter.trim().toLowerCase()),
  );
  const event = current?.events.includes(topic) ? topic : current?.events[0];
  const tabs = [
    ["endpoints", t("Endpoints", "এন্ডপয়েন্ট")],
    ["events", t("Event catalog", "ইভেন্ট তালিকা")],
    ["archived", t("Archive", "আর্কাইভ")],
  ] as const;
  return (
    <div className="min-w-0 space-y-5 text-sm text-slate-800">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="max-w-xl">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">
            {t("Webhooks", "ওয়েবহুক")}
          </h1>
          <p className="mt-1 text-slate-600">
            {t(
              "Send signed updates to your website when orders, stock or payments change.",
              "অর্ডার, মজুত বা পেমেন্ট বদলালে ওয়েবসাইটে স্বাক্ষরিত বার্তা পাঠান।",
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <PdfLink slug="webhooks" label="Webhooks PDF" className={action} />
          <a className={action} href="/developers/webhooks">
            <BookOpen size={16} />
            {t("Developer guide", "ডেভেলপার গাইড")}
          </a>
          {!archive && can("create") && (
            <button
              className={primary}
              disabled={locked || !!block || !!setup}
              onClick={() => {
                view("endpoints");
                open("new");
                tell("");
              }}
            >
              <Plus size={16} />
              {t("Add endpoint", "এন্ডপয়েন্ট যোগ করুন")}
            </button>
          )}
        </div>
      </header>
      {error && (
        <div role="alert" className={panel}>
          {error}{" "}
          <button className={action} onClick={() => void reload(selected)}>
            {t("Retry", "আবার চেষ্টা")}
          </button>
        </div>
      )}
      {!access && !error && <p role="status">{t("Checking business access…", "অনুমতি যাচাই হচ্ছে…")}</p>}
      {access && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-slate-600">
            <span>
              {access.impact.name} · {t("Plan usage", "প্ল্যানের ব্যবহার")} {access.quotas.webhooks.used} /{" "}
              {access.quotas.webhooks.max ?? "∞"}
            </span>
            <button disabled={busy || !!setup} className={action} onClick={() => void reload(selected)}>
              <RefreshCw size={14} />
              {t("Refresh", "রিফ্রেশ")} · {asOf ? new Date(asOf).toLocaleTimeString() : "—"}
            </button>
          </div>
          {block && (
            <p className="rounded-xl bg-amber-50 p-4 text-amber-950">
              {restriction(block, bn)}{" "}
              <a href="/account/integrations" className="underline">
                {t("Review integrations", "ইন্টিগ্রেশন দেখুন")}
              </a>
            </p>
          )}
          {!archive && !error && (
            <section>
              <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
                {[
                  { title: t("Active endpoints", "সক্রিয় সংযোগ"), value: active, icon: Webhook },
                  { title: t("Delivered", "পাঠানো হয়েছে"), value: good, icon: CheckCircle2 },
                  { title: t("Failed", "ব্যর্থ"), value: bad, icon: TriangleAlert },
                  {
                    title: t("Success rate", "সফলতার হার"),
                    value: good + bad ? ((100 * good) / (good + bad)).toFixed(1) + "%" : "—",
                    icon: Activity,
                  },
                ].map(({ title, value, icon: Icon }) => (
                  <article key={title} className={panel}>
                    <Icon className="mb-3 text-indigo-700" size={18} />
                    <p className="text-2xl font-semibold tabular-nums">{value}</p>
                    <p className="text-slate-600">{title}</p>
                  </article>
                ))}
              </div>
              <p className="mt-2 flex items-center gap-2 text-xs text-slate-600">
                <Clock3 size={14} />
                {t(
                  "Live deliveries · last 24 hours · pending",
                  "লাইভ ডেলিভারি · গত ২৪ ঘণ্টা · অপেক্ষায়",
                )}{" "}
                {sum("pending")}
              </p>
            </section>
          )}
          {notice && (
            <p role="status" className="rounded-xl bg-indigo-50 p-3 text-indigo-950">
              {notice}
            </p>
          )}
          {secret && (
            <section ref={secretPanel} tabIndex={-1} role="alert" className={panel}>
              <strong>{t("Signing secret · shown once", "স্বাক্ষরের কী · একবারই দেখানো হবে")}</strong>
              <p>
                {t(
                  "Save this in your receiver’s server settings before leaving this page.",
                  "এই পৃষ্ঠা ছাড়ার আগে সার্ভারে কী সংরক্ষণ করুন।",
                )}
              </p>
              <code className="my-3 block break-all rounded bg-slate-100 p-3">{secret}</code>
              <button
                className={action}
                onClick={() =>
                  navigator.clipboard?.writeText(secret).then(
                    () => tell(t("Copied", "কপি হয়েছে")),
                    () => tell(t("Select the key and copy manually.", "ম্যানুয়ালি কপি করুন।")),
                  )
                }
              >
                {t("Copy", "কপি")}
              </button>{" "}
              <button
                className={primary}
                onClick={() => {
                  reveal("");
                  tell("");
                }}
              >
                {t("I saved it", "সংরক্ষণ করেছি")}
              </button>
            </section>
          )}
          {setup && !error ? (
            <HookSetup
              key={setup}
              access={access}
              existing={setup === "edit" ? current : undefined}
              busy={busy}
              cancel={() => open(undefined)}
              submit={(path, body) => run(() => hookPost(id, path, body))}
            />
          ) : (
            <>
              <nav className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
                {tabs.map(([key, label]) => (
                  <button
                    key={key}
                    className={tab === key ? primary : action}
                    aria-pressed={tab === key}
                    disabled={busy || !!secret}
                    onClick={() => {
                      view(key);
                      search("");
                      byScope("");
                      tell("");
                      if (archive !== (key === "archived")) {
                        version.current++;
                        setRows([]);
                        pick(undefined);
                        history([]);
                        setArchive(!archive);
                      }
                    }}
                  >
                    {label}
                  </button>
                ))}
              </nav>
              {tab === "events" ? (
                <section className={panel}>
                  <input
                    className={input}
                    aria-label={t("Find event", "ইভেন্ট খুঁজুন")}
                    placeholder={t("Find an event", "ইভেন্ট খুঁজুন")}
                    value={filter}
                    onChange={(e) => search(e.target.value)}
                  />
                  {catalog
                    .filter((r) => r.join(" ").toLowerCase().includes(filter.toLowerCase()))
                    .map(([key, en, bd]) => (
                      <div
                        className="flex flex-wrap justify-between gap-2 border-b border-slate-100 py-3"
                        key={key}
                      >
                        <code>{key}</code>
                        {t(en, bd)}
                      </div>
                    ))}
                </section>
              ) : (
                !error && (
                  <div className="grid items-start gap-4 lg:grid-cols-[minmax(220px,1fr)_2fr]">
                    <aside className={panel}>
                      <input
                        aria-label={t("Search endpoints", "সংযোগ খুঁজুন")}
                        placeholder={t("Search endpoints", "সংযোগ খুঁজুন")}
                        className={input}
                        value={filter}
                        onChange={(e) => search(e.target.value)}
                      />
                      <select
                        className={input + " mt-2 w-full"}
                        value={scope}
                        aria-label={t("Filter by scope", "উৎস দিয়ে খুঁজুন")}
                        onChange={(e) => byScope(e.target.value)}
                      >
                        <option value="">{t("All scopes", "সব উৎস")}</option>
                        {Array.from(
                          new Map(
                            rows.map((e) => [
                              e.integrationId
                                ? "site" + e.integrationId
                                : e.locationId
                                  ? "branch" + e.locationId
                                  : "all",
                              e.integrationId
                                ? t("Site", "সাইট") + " #" + e.integrationId
                                : e.locationId
                                  ? t("Branch", "শাখা") + " #" + e.locationId
                                  : t("Entire business", "সম্পূর্ণ ব্যবসা"),
                            ]),
                          ).entries(),
                        ).map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                      {matches.map((e) => (
                        <button
                          key={e.id}
                          disabled={busy || !!secret}
                          aria-pressed={e.id === selected}
                          className={
                            "mt-3 block w-full break-all rounded-xl border p-3 text-left " +
                            (e.id === selected
                              ? "border-indigo-500 bg-indigo-50"
                              : "border-slate-200 hover:bg-slate-50")
                          }
                          onClick={() => {
                            history([]);
                            pick(e.id);
                            choose("");
                            tell("");
                            void reload(e.id);
                          }}
                        >
                          <strong>{e.name || e.url}</strong>
                          <span className="block text-xs leading-6">
                            {e.events.length} {t("events", "ইভেন্ট")} · {webhookLabel(e.environment, bn)}
                          </span>
                          {e.counts.last && (
                            <span className="block text-xs">
                              {t("Last delivered", "সর্বশেষ ডেলিভারি")} ·{" "}
                              {new Date(e.counts.last).toLocaleString(bn ? "bn-BD" : "en-GB")}
                            </span>
                          )}
                          <span className="text-xs font-medium">
                            {e.status !== "active"
                              ? webhookLabel(e.status, bn)
                              : e.incident || e.counts.failed >= 3
                                ? t("Failing", "ব্যর্থ")
                                : e.counts.failed
                                  ? t("Needs attention", "যাচাই করুন")
                                  : e.counts.last
                                    ? t("Healthy", "সচল")
                                    : t("No recent live success", "সম্প্রতি সফল ডেলিভারি নেই")}
                          </span>
                        </button>
                      ))}
                      {!matches.length && (
                        <p className="mt-3">{t("No matching endpoints", "কোনো সংযোগ পাওয়া যায়নি")}</p>
                      )}
                    </aside>
                    {!current ? (
                      <section className={panel}>
                        <Webhook className="mb-4 text-indigo-700" />
                        <h2 className="text-lg font-semibold">
                          {archive
                            ? t("No archived endpoints", "আর্কাইভ খালি")
                            : t("Connect your first website", "প্রথম ওয়েবসাইট যুক্ত করুন")}
                        </h2>
                        <p className="my-3">
                          {t(
                            "Ask your developer for the HTTPS address that receives notifications. WooCommerce order import is configured separately under Integrations.",
                            "ডেভেলপারের কাছ থেকে HTTPS ঠিকানা নিন। WooCommerce অর্ডারের জন্য ইন্টিগ্রেশন ব্যবহার করুন।",
                          )}
                        </p>
                        <a className={action} href="/developers/webhooks">
                          {t("Explore a sample", "নমুনা দেখুন")}
                          <ArrowUpRight size={15} />
                        </a>
                      </section>
                    ) : (
                      <article key={current.id} className={panel + " space-y-4"}>
                        <h2 className="break-all text-lg font-semibold">
                          {current.name || t("Endpoint", "এন্ডপয়েন্ট")} #{current.id}
                        </h2>
                        <p className="break-all">{current.url}</p>
                        <p>{current.description}</p>
                        <p>
                          {current.integrationId
                            ? t("Store", "স্টোর") + " #" + current.integrationId
                            : current.locationId
                              ? t("Branch", "শাখা") + " #" + current.locationId
                              : t("Entire business", "সম্পূর্ণ ব্যবসা")}{" "}
                          · {webhookLabel(current.status, bn)} · {webhookLabel(current.environment, bn)}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {current.events.map((v) => (
                            <code className="break-all rounded bg-slate-100 px-2 py-1 text-xs" key={v}>
                              {v}
                            </code>
                          ))}
                        </div>
                        {!archive && (
                          <div className="flex flex-wrap items-center gap-2">
                            {current.status === "verifying" && (
                              <p className="w-full rounded-lg bg-indigo-50 p-3">
                                {current.verifiedAt
                                  ? t(
                                      "Test delivered. Confirm signature verification on your server before activation.",
                                      "পরীক্ষা সফল। সক্রিয় করার আগে সার্ভারে স্বাক্ষর যাচাই করুন।",
                                    )
                                  : t(
                                      "Waiting for verification. Send a sample after installing your key.",
                                      "যাচাই বাকি। কী সংরক্ষণ করে নমুনা পাঠান।",
                                    )}
                              </p>
                            )}
                            {can("edit") && (
                              <>
                                <button
                                  className={action}
                                  disabled={!writable}
                                  onClick={() => open("edit")}
                                >
                                  {t("Edit settings", "সম্পাদনা")}
                                </button>
                                {current.status === "active" && (
                                  <button
                                    disabled={!writable}
                                    className={action}
                                    onClick={() => {
                                      if (
                                        confirm(
                                          t(
                                            "Pause and cancel queued deliveries? Events during the pause will be skipped.",
                                            "অপেক্ষমাণ ডেলিভারি বাতিল করে বন্ধ করবেন?",
                                          ),
                                        )
                                      )
                                        void run(() =>
                                          hookPost(id, "/" + current.id + "/settings", {
                                            action: "pause",
                                            revision: current.revision,
                                          }),
                                        );
                                    }}
                                  >
                                    {t("Pause", "বন্ধ রাখুন")}
                                  </button>
                                )}
                                {current.status === "verifying" && current.verifiedAt && (
                                  <button
                                    disabled={!writable}
                                    className={primary}
                                    onClick={() =>
                                      void run(() =>
                                        hookPost(id, "/" + current.id + "/settings", {
                                          action: "activate",
                                          revision: current.revision,
                                        }),
                                      )
                                    }
                                  >
                                    {t("Activate endpoint", "সক্রিয় করুন")}
                                  </button>
                                )}
                              </>
                            )}
                            {can("test") && current.status !== "paused" && (
                              <>
                                <select
                                  aria-label={t("Test event", "পরীক্ষার ইভেন্ট")}
                                  className={input}
                                  value={event}
                                  onChange={(e) => choose(e.target.value)}
                                >
                                  {current.events.map((v) => (
                                    <option key={v}>{v}</option>
                                  ))}
                                </select>
                                <button
                                  className={primary}
                                  disabled={!writable}
                                  onClick={() =>
                                    void run(() =>
                                      hookPost(id, "/" + current.id + "/test", {
                                        event: event === "*" ? "order.created" : event,
                                      }),
                                    )
                                  }
                                >
                                  {t("Send test event", "পরীক্ষামূলক ইভেন্ট পাঠান")}
                                </button>
                              </>
                            )}
                            {can("edit") && current.status === "paused" && (
                              <button
                                className={action}
                                disabled={!writable}
                                onClick={() =>
                                  void run(() => hookPost(id, "/" + current.id + "/resume"))
                                }
                              >
                                {t("Resume", "চালু করুন")}
                              </button>
                            )}
                            {can("archive") && (
                              <button
                                className={action + " text-red-700"}
                                disabled={locked}
                                onClick={() => {
                                  if (
                                    confirm(
                                      current.url +
                                        "\n" +
                                        t(
                                          "Archive this endpoint and cancel pending deliveries? History will be retained.",
                                          "সংযোগ আর্কাইভ করে অপেক্ষমাণ ডেলিভারি বাতিল করবেন? ইতিহাস থাকবে।",
                                        ),
                                    )
                                  )
                                    void run(() => deleteWebhookEndpoint(id, current.id));
                                }}
                              >
                                {t("Archive", "আর্কাইভ")}
                              </button>
                            )}
                          </div>
                        )}
                        {!archive && can("rotate") && (
                          <details className={panel}>
                            <summary className="cursor-pointer font-semibold">
                              {t("Signing keys", "স্বাক্ষরের কী")} · v{current.keyVersion}
                            </summary>
                            <p className="my-3">
                              {t(
                                "Install a new key, confirm it with a test, then promote. Receivers can check the previous signature during overlap.",
                                "নতুন কী সংরক্ষণ করে পরীক্ষা করুন। চালু করার পরও কিছু সময় আগের স্বাক্ষর যাচাই করা যাবে।",
                              )}
                            </p>
                            <div className="flex flex-wrap gap-2">
                              {current.staged && (
                                <label>
                                  {t("Overlap hours", "একসঙ্গে চালু (ঘণ্টা)")}
                                  <select
                                    className={input}
                                    value={hours}
                                    onChange={(e) => overlap(Number(e.target.value))}
                                  >
                                    {[0, 1, 6, 24, 48, 72].map((n) => (
                                      <option key={n}>{n}</option>
                                    ))}
                                  </select>
                                </label>
                              )}
                              {(
                                [
                                  [
                                    !current.staged &&
                                      current.status === "active" &&
                                      (!current.retireAt || Date.parse(current.retireAt) <= asOf),
                                    "stage",
                                    t("Generate next key", "নতুন কী তৈরি"),
                                  ],
                                  [current.staged, "discard", t("Discard pending key", "নতুন কী বাতিল")],
                                  [
                                    current.ready,
                                    "promote",
                                    t("Promote verified key", "যাচাইকৃত কী চালু"),
                                  ],
                                  [
                                    !!current.retireAt,
                                    "retire",
                                    t("Retire previous key", "আগের কী সরান"),
                                  ],
                                  [
                                    access.sharedKeys,
                                    "revoke",
                                    t("Revoke all and replace", "সব বাতিল ও পরিবর্তন"),
                                  ],
                                ] as const
                              ).map(
                                ([visible, op, title]) =>
                                  visible && (
                                    <button
                                      className={action}
                                      disabled={!writable}
                                      key={op}
                                      onClick={() => {
                                        if (
                                          confirm(
                                            title +
                                              "? " +
                                              (op === "revoke"
                                                ? t(
                                                    "Cancels pending deliveries and requires verification.",
                                                    "অপেক্ষমাণ ডেলিভারি বাতিল হবে। পুনরায় যাচাই আবশ্যক।",
                                                  )
                                                : ""),
                                          )
                                        )
                                          void run(() =>
                                            hookPost(id, "/" + current.id + "/keys", {
                                              action: op,
                                              hours,
                                              revision: current.revision,
                                            }),
                                          );
                                      }}
                                    >
                                      {title}
                                    </button>
                                  ),
                              )}
                            </div>
                            {current.staged && !current.ready && (
                              <p>
                                {t(
                                  "Send a test using the new signature and confirmation header.",
                                  "নতুন কী ও নিশ্চিতকরণ হেডার দিয়ে পরীক্ষা করুন।",
                                )}
                              </p>
                            )}
                            {current.retireAt && (
                              <p>
                                {t("Overlap ends", "সময় শেষ")}{" "}
                                {new Date(current.retireAt).toLocaleString()}
                              </p>
                            )}
                          </details>
                        )}
                        {can("history") && (
                          <Performance
                            business={id}
                            endpoint={current.id}
                            refresh={refreshId}
                            owner={!!access.sharedKeys && writable}
                            audit={can("audit")}
                            save={(body) => run(() => hookPost(id, "/" + current.id + "/monitor", body))}
                          />
                        )}
                        {can("history") && (
                          <HookHistory
                            business={id}
                            endpoint={current}
                            rows={deliveries}
                            error={historyError}
                            allowed={
                              can("replay") &&
                              writable &&
                              ["active", "verifying"].includes(current.status)
                            }
                            perform={(path, body) => run(() => hookPost(id, path, body))}
                          />
                        )}
                      </article>
                    )}
                  </div>
                )
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
