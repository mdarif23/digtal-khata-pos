"use client";
import Link from "next/link";
import { PdfLink, CopyGuide } from "../document-link";
import { GuideHelp } from "./guide-help";
import { useState, useEffect, useCallback, useRef } from "react";
import { Store, ShoppingBag, Code2, RefreshCw, ArrowRight, ShieldCheck } from "lucide-react";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";
import { fetchBusinessOperations, type ChannelAccess } from "@/lib/api/account";
import { archiveStorefront } from "@/lib/api/online-store";
import {
  checkStore,
  type StoreHealth,
  connectWoocommerce,
  disconnectIntegration,
  syncProducts,
  syncStock,
  fetchSyncLogs,
  fetchIntegrations,
  fetchStorefrontKeys,
  createStorefrontKey,
  resumeStorefrontKey,
  revokeStorefrontKey,
  resetSandbox,
  type ApiResult,
  type Integration,
  type StorefrontKey,
  type SyncLog,
} from "@/lib/api/integrations";
import { SyncMonitor, syncTaskName } from "./sync-monitor";
import { StoreHistory, StoreOperations } from "./store-operations";
import { SetupGuide } from "./setup-guide";
import { NightlyReview } from "./nightly-review";
import { StorePolicyEditor } from "./store-policy-editor";
import { ModeReview, restriction } from "./mode-review";

const panel = "rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-4";
const primary =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-700 px-4 py-2.5 font-medium text-white hover:bg-indigo-800 disabled:opacity-50";
const secondary =
  "inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50";
const link = "font-medium text-indigo-700 underline underline-offset-4";
const field = "mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-base";
const title = "font-semibold text-base text-slate-950";
type Path = "hosted" | "stores" | "api";
type Secret = { secretKey: string; publishableKey: string };
export function IntegrationsCenter() {
  const { businessId } = useActiveBusiness();
  const bn = useBn();
  return businessId ? (
    <BusinessIntegrations key={businessId} id={businessId} />
  ) : (
    <Link className={link} href="/dashboard">
      {bn ? "ব্যবসা বাছুন" : "Select a business"}
    </Link>
  );
}

function BusinessIntegrations({ id }: { id: number }) {
  const bn = useBn();
  const t = (en: string, bd: string) => (bn ? bd : en);
  const date = (v: string | null) =>
    v
      ? new Date(v).toLocaleString(bn ? "bn-BD" : "en-GB", { dateStyle: "medium", timeStyle: "short" })
      : t("Never", "কখনো না");
  const [access, setAccess] = useState<ChannelAccess>();
  const [stores, setStores] = useState<Integration[]>();
  const [keys, setKeys] = useState<StorefrontKey[]>();
  const [path, choose] = useState<Path>("stores");
  const [secret, reveal] = useState<Secret>();
  const [sample, setSample] = useState(false);
  const [form, open] = useState(false);
  const [expired, setExpired] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [changingMode, setChangingMode] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const [frequency, setFrequency] = useState(60);
  const [checked, setChecked] = useState<string>();
  const [stale, setStale] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const gen = useRef(0);
  const pendingFocus = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (pendingFocus.current !== undefined) cancelAnimationFrame(pendingFocus.current);
  }, []);
  const reload = useCallback(async () => {
    const run = ++gen.current;
    setLoading(true);
    open(false);
    setExpired(false);
    const res = await fetchBusinessOperations(id);
    const a = res.data?.operations?.channels;
    if (run !== gen.current) return;
    if (
      !res.ok ||
      a?.businessId !== id ||
      !a.impact?.revision ||
      !a.blocked ||
      !["physical_only", "online_only", "omnichannel"].includes(a.impact.mode)
    ) {
      setAccess(undefined);
      reveal(undefined);
      setExpired(res.status === 401);
      setLoading(false);
      return;
    }
    const [s, k] = await Promise.all([
      a.manageWoo ? fetchIntegrations(id) : undefined,
      a.manageKeys ? fetchStorefrontKeys(id) : undefined,
    ]);
    if (run !== gen.current) return;
    setExpired(s?.status === 401 || k?.status === 401);
    setAccess(a);
    setChecked(undefined);
    setStale(false);
    setStores(s?.ok ? s.data : undefined);
    setKeys(k?.ok ? k.data : undefined);
    if (!a.manageKeys || k?.status === 401 || k?.status === 403 || s?.status === 401) reveal(undefined);
    setLoading(false);
  }, [id]);
  useEffect(() => {
    const hash = () => {
      const value = window.location.hash.slice(1);
      if (["stores", "hosted", "api"].includes(value)) {
        choose(value as Path);
        open(false);
        reveal(undefined);
      }
    };
    const clear = () => {
      reveal(undefined);
      open(false);
    };
    const cancel = scheduleLoad(() => {
      hash();
      return reload();
    });
    window.addEventListener("hashchange", hash);
    window.addEventListener("pagehide", clear);
    return () => {
      cancel();
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("pagehide", clear);
    };
  }, [reload]);
  const locked = busy || changingMode || loading || expired;
  const watching = Boolean(access?.manageWoo && stores?.length && !locked && !form && !secret);
  useEffect(() => {
    if (!watching || !frequency || refreshing) return;
    const refreshStores = async () => {
      if (!watching || document.hidden) return;
      const version = gen.current;
      const result = await fetchIntegrations(id).catch(() => null);
      if (version !== gen.current) return;
      if (result?.status === 401 || result?.status === 403) {
        setStores(undefined);
        await reload();
        return;
      }
      if (!result?.ok || !Array.isArray(result.data)) {
        setStale(true);
        return;
      }
      setStores(result.data);
      setChecked(new Date().toISOString());
      setStale(false);
    };
    let cancelled = false;
    const check = async () => {
      if (cancelled) return;
      if (document.hidden) return;
      cancelled = true;
      setRefreshing(true);
      try {
        await refreshStores();
      } finally {
        setRefreshing(false);
      }
    };
    const timer = window.setTimeout(check, frequency * 1000);
    document.addEventListener("visibilitychange", check);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [watching, frequency, refreshing, id, reload]);
  const retry = (
    <div className="flex flex-wrap gap-3 items-center" role="alert">
      {expired ? (
        <Link className={link} href="/sign-in">
          {t("Sign in again", "আবার লগইন করুন")}
        </Link>
      ) : (
        <button
          className={secondary}
          disabled={busy || loading}
          onClick={() => {
            reveal(undefined);
            void reload();
          }}
        >
          <RefreshCw size={15} />
          {t("Retry", "আবার চেষ্টা করুন")}
        </button>
      )}
    </div>
  );
  if (!access)
    return loading ? (
      <p role="status">{t("Checking business access…", "ব্যবসার অনুমতি যাচাই হচ্ছে…")}</p>
    ) : (
      <div className={panel}>
        <p>
          {t(
            "We couldn’t verify this business. Your stores and keys may still be connected.",
            "ব্যবসা যাচাই করা যায়নি। স্টোর ও কী এখনও চালু থাকতে পারে।",
          )}
        </p>
        {retry}
      </div>
    );
  const { impact: m, blocked, quotas, sources, webhookSummary: hooks } = access;
  function focusPanel(target: string, block: ScrollLogicalPosition) {
    const trigger = document.activeElement;
    if (pendingFocus.current !== undefined) cancelAnimationFrame(pendingFocus.current);
    pendingFocus.current = requestAnimationFrame(() => {
      pendingFocus.current = undefined;
      // The user may already have navigated to another control during render.
      if (document.activeElement !== trigger && document.activeElement !== document.body) return;
      const panel = document.getElementById(target);
      panel?.focus({ preventScroll: true });
      panel?.scrollIntoView({ block });
    });
  }
  function openPath(tab: Path) {
    if (busy || changingMode) return;
    choose(tab);
    reveal(undefined);
    open(false);
    setNotice(undefined);
    window.history.replaceState(window.history.state, "", "#" + tab);
    focusPanel("setup", "nearest");
  }
  function inspectRecord(tab: Path, record: number) {
    const prefix = tab === "stores" ? "connection-" : tab === "api" ? "api-key-" : "hosted-";
    focusPanel(prefix + record, "start");
  }
  const websites =
    access.keySites ??
    stores?.filter((s) => s.platform === "custom_storefront" && s.status === "connected") ??
    [];
  const canIssueLive =
    !!access.sharedKeys || websites.length > 0 || (access.manageWoo && sources.length > 0);
  const source = sources.find((s) => s.isDefault) ?? sources[0];
  const count = (q: { used: number; max: number | null }) =>
    q.used + (q.max === null ? "" : " / " + q.max);
  const issue = (reason: typeof blocked.mode) =>
    reason && (
      <p className="rounded-lg bg-amber-50 p-3 text-amber-950">
        {restriction(reason, bn)}{" "}
        {reason === "mode" ? (
          <Link href="#business-mode" className={link}>
            {t("Business mode", "বিক্রির ধরন")}
          </Link>
        ) : ["subscription", "limit", "plan"].includes(reason) ? (
          <Link href="/account/subscription" className={link}>
            {t("View plan", "প্ল্যান দেখুন")}
          </Link>
        ) : reason === "location" ? (
          <Link href="/account/business-operations" className={link}>
            {t("Locations", "শাখা")}
          </Link>
        ) : null}
      </p>
    );
  const paths = [
    {
      id: "hosted",
      icon: Store,
      label: t("I need a website", "ওয়েবসাইট চাই"),
      description: t(
        "Build an ezPos store with your own catalog, delivery and payment settings.",
        "ক্যাটালগ, ডেলিভারি ও পেমেন্ট দিয়ে ezPos স্টোর তৈরি করুন।",
      ),
      status: t("Hosted stores", "হোস্টেড স্টোর") + " · " + count(quotas.hosted),
    },
    {
      id: "stores",
      icon: ShoppingBag,
      label: t("WooCommerce & websites", "WooCommerce ও ওয়েবসাইট"),
      description: t(
        "Connect WooCommerce or manage checkout and stock for an existing website.",
        "WooCommerce যুক্ত করুন অথবা সাইটের চেকআউট ও মজুত সেট করুন।",
      ),
      status: t("Store connections", "স্টোর সংযোগ") + " · " + count(quotas.woo),
    },
    {
      id: "api",
      icon: Code2,
      label: t("I have a developer", "আমার ডেভেলপার আছে"),
      description: t(
        "Give a custom website limited access to the catalog or checkout.",
        "নিজের সাইটকে ক্যাটালগ বা অর্ডারের অনুমতি দিন।",
      ),
      status:
        access.manageKeys && keys
          ? t("Live keys", "চালু কী") +
            " · " +
            keys.filter(
              (k) =>
                !k.revokedAt &&
                !k.sandboxOnly &&
                !k.suspendedAt &&
                (!k.expiresAt || Date.parse(k.expiresAt) > Date.parse(access.verifiedAt)),
            ).length
          : t("Website API", "ওয়েবসাইট API"),
    },
  ] as const;
  async function write<T>(
    send: () => Promise<ApiResult<T>>,
    warning?: string,
    onSuccess?: (result: T) => void,
  ) {
    if (locked || (warning && !window.confirm(m.name + " · " + warning))) return;
    setBusy(true);
    setNotice(undefined);
    reveal(undefined);
    try {
      const result = await send();
      const uncertain =
        !result.ok && (result.status === 0 || result.status >= 500 || result.status < 400);
      setNotice({
        ok: result.ok,
        text: uncertain
          ? t(
              "Result unknown. Check the refreshed records and activity before trying again.",
              "ফলাফল অনিশ্চিত। আবার চেষ্টা করার আগে রেকর্ড ও কার্যক্রম দেখুন।",
            )
          : result.message,
      });
      if (result.ok && result.data) onSuccess?.(result.data);
      await reload();
      if (result.status === 401) setExpired(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="space-y-6 break-words text-sm leading-6 text-slate-700 [&_button]:cursor-pointer [&_button:disabled]:cursor-default [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-4 [&_:focus-visible]:outline-indigo-600">
      <header className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">
            {t("Integrations", "ইন্টিগ্রেশন")}
          </h1>
          <button
            className={secondary}
            disabled={changingMode || loading || busy}
            onClick={() => {
              setNotice(undefined);
              reveal(undefined);
              void reload();
            }}
          >
            <RefreshCw size={15} />
            {t("Refresh", "রিফ্রেশ")}
          </button>
        </div>
        <div className="rounded-xl bg-slate-900 p-4 text-slate-200 flex items-center justify-between flex-wrap gap-3">
          <div className="min-w-0">
            <p className="text-base font-semibold text-white">{m.name}</p>
            <p>
              {access.plan} · {t("Stock location", "স্টক শাখা")} ·{" "}
              {source?.name ?? t("None assigned", "নির্ধারিত নেই")}
            </p>
          </div>
          <p className="flex items-center gap-2 text-xs">
            <ShieldCheck size={17} className="text-emerald-300" />
            {loading
              ? t("Checking…", "যাচাই হচ্ছে…")
              : t("Access checked", "অনুমতি যাচাই হয়েছে") + " · " + date(access.verifiedAt)}
          </p>
        </div>
        {expired && retry}
        {m.mode !== "physical_only" && (
          <p className="text-sm text-slate-600">
            {m.stores.some((s) => s.status === "error" || s.status === "paused")
              ? t("Review the stores that need attention below.", "নিচে স্থগিত ও সমস্যাযুক্ত স্টোরগুলো দেখুন।")
              : !source
                ? t(
                    "Check your assigned locations before connecting a store.",
                    "স্টোর যুক্ত করার আগে আপনার শাখা দেখুন।",
                  )
                : access.canReview &&
                    !m.stores.length &&
                    !m.keys &&
                    !m.hosted.some((s) => s.status === "published")
                  ? t(
                      "Online selling is enabled. Choose a setup path below to start taking orders.",
                      "অনলাইন বিক্রি চালু আছে। অর্ডার নিতে নিচে সেটআপ বাছুন।",
                    )
                  : t(
                      "Review your website, stock and payment settings before taking orders.",
                      "অর্ডার নেওয়ার আগে সাইট, স্টক ও পেমেন্ট দেখুন।",
                    )}
          </p>
        )}
      </header>
      <details lang="en" className="rounded-xl border border-indigo-100 bg-indigo-50/50 px-4 py-3">
        <summary className="cursor-pointer font-semibold text-indigo-950">Developer resources · English PDFs</summary>
        <p className="mt-3">Share a public guide with your developer. Keep account details and API keys private.</p>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          <PdfLink slug="complete-guide" label="Full guide" className={link+" inline-flex min-h-10 items-center gap-1"} />
          <PdfLink slug="quick-start" label="Merchant quick start" className={link+" inline-flex min-h-10 items-center gap-1"} />
          <CopyGuide className={link+" inline-flex min-h-10 items-center gap-1"} />
          <a href="/developers#library" className={link}>All downloads</a>
        </div>
        <div className="flex flex-wrap gap-x-4">
          <GuideHelp topic="mode"/><GuideHelp topic="branch"/><GuideHelp topic="payment"/>
        </div>
      </details>
      <SetupGuide
        access={access}
        stores={stores}
        keys={keys}
        disabled={locked || form || !!secret}
        start={(tab, create, selected) => {
          openPath(tab);
          if (selected) inspectRecord(tab, selected);
          if (create) {
            setSample(tab === "api");
            open(true);
          }
        }}
      />
      <ModeReview
        access={access}
        disabled={locked || form || !!secret}
        openPath={openPath}
        onSaving={setChangingMode}
        onSaved={reload}
      />
      {stores && access.manageWoo && (
        <StoreOperations
          stores={stores}
          asOf={checked ?? access.verifiedAt}
          frequency={frequency}
          setFrequency={setFrequency}
          stale={stale}
          refreshing={refreshing}
          disabled={locked || form || !!secret}
          review={(site) => {
            openPath("stores");
            inspectRecord("stores", site);
          }}
        />
      )}
      <section className="space-y-3">
        <h2 className={title}>{t("How do you want to sell online?", "কীভাবে অনলাইনে বিক্রি করবেন?")}</h2>
        <div className="grid gap-3 md:grid-cols-3">
          {paths.map(({ id: tab, icon: Icon, label, description, status }) => (
            <button
              key={tab}
              disabled={busy}
              aria-pressed={path === tab}
              aria-controls="setup"
              onClick={() => openPath(tab)}
              className={
                "rounded-xl p-4 flex flex-col text-left gap-2 border " +
                (path === tab
                  ? "bg-indigo-50 border-indigo-500 ring-1 ring-indigo-500"
                  : "bg-white border-slate-200 hover:border-indigo-400")
              }
            >
              <span className="flex w-full justify-between text-indigo-700">
                <Icon size={22} />
                <ArrowRight size={18} />
              </span>
              <strong className="text-slate-900 font-semibold">{label}</strong>
              <span className="flex-1">{description}</span>
              <span className="text-xs font-semibold text-indigo-800">{status}</span>
            </button>
          ))}
        </div>
      </section>
      <section id="setup" tabIndex={-1} className={panel} aria-busy={busy || loading}>
        {notice && (
          <p
            className={
              notice.ok
                ? "bg-emerald-50 p-3 rounded-lg text-emerald-900"
                : "bg-red-50 p-3 rounded-lg text-red-900"
            }
            role={notice.ok ? "status" : "alert"}
          >
            {notice.text}
          </p>
        )}
        {path === "hosted" && (
          <>
            <h2 className={title} id="hosted">
              {t("Hosted stores", "হোস্টেড স্টোর")}
            </h2>
            {issue(blocked.hosted)}
            <p>
              {t(
                "Start with a draft, then check products, domain, delivery and payments before publishing.",
                "প্রথমে খসড়া তৈরি করুন। প্রকাশের আগে পণ্য, ডোমেইন, ডেলিভারি ও পেমেন্ট দেখুন।",
              )}
            </p>
            {m.hosted.map((site) => (
              <div
                key={site.id}
                id={"hosted-" + site.id}
                tabIndex={-1}
                className="scroll-mt-20 flex flex-wrap gap-3 items-center justify-between border-t border-slate-200 pt-3"
              >
                <span>
                  {site.name} · {site.status}
                </span>
                {access.manageKeys && (
                  <button
                    className={secondary}
                    disabled={locked}
                    onClick={() =>
                      write(
                        () => archiveStorefront(id, site.id),
                        site.name +
                          " · " +
                          t(
                            "Archive this website? Its public pages will go offline. Review outstanding orders first.",
                            "সাইটটি আর্কাইভ করবেন? পেজ বন্ধ হবে। আগে বাকি অর্ডার দেখুন।",
                          ),
                      )
                    }
                  >
                    {t("Archive", "আর্কাইভ")}
                  </button>
                )}
              </div>
            ))}
            <Link className={primary} href="/account/online-store">
              {t("Open online store", "অনলাইন স্টোর খুলুন")}
              <ArrowRight size={15} />
            </Link>
          </>
        )}
        {path === "stores" && (
          <>
            <h2 id="stores" className={title}>
              {t("Connected stores", "যুক্ত স্টোর")}
            </h2>
            <div lang="en" className="flex flex-wrap items-center gap-x-4">
              <PdfLink slug="woocommerce" label="WooCommerce setup PDF" className={link+" inline-flex min-h-10 items-center gap-1"} />
              <GuideHelp topic="sync" /><GuideHelp topic="nightly" />
            </div>
            {issue(blocked.woo)}
            {access.manageWoo &&
              (!stores ? (
                <div>
                  {t(
                    "Stores unavailable. Existing stores may still be syncing.",
                    "স্টোর লোড হয়নি। আগের সিঙ্ক চলতে পারে।",
                  )}
                  {retry}
                </div>
              ) : (
                <>
                  {!stores.length && (
                    <p>
                      {t(
                        "No stores connected at your assigned locations yet.",
                        "আপনার শাখায় কোনো স্টোর যুক্ত হয়নি।",
                      )}
                    </p>
                  )}
                  {!blocked.woo && !form && (
                    <button className={primary} disabled={locked} onClick={() => open(true)}>
                      {t("Connect WooCommerce", "WooCommerce যুক্ত করুন")}
                    </button>
                  )}
                  {form && !blocked.woo && (
                    <form
                      className="space-y-4 rounded-xl bg-slate-50 p-4"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const data = new FormData(e.currentTarget);

                        const branch = sources.find((s) => s.id === Number(data.get("location")));
                        const name = String(data.get("name")).trim();
                        const storeUrl = String(data.get("url")).trim();
                        let parsed: URL | undefined;
                        try {
                          parsed = new URL(storeUrl);
                        } catch {
                          parsed = undefined;
                        }
                        if (
                          !branch ||
                          parsed?.protocol !== "https:" ||
                          parsed.username ||
                          parsed.password ||
                          parsed.search ||
                          parsed.hash
                        ) {
                          setNotice({
                            ok: false,
                            text: t(
                              "Choose a branch and enter the HTTPS store address without credentials, a query or a fragment.",
                              "শাখা বাছুন এবং লগইন তথ্য, কুয়েরি বা ফ্র্যাগমেন্ট ছাড়া HTTPS ঠিকানা দিন।",
                            ),
                          });
                          return;
                        }
                        const fields =
                          e.currentTarget.querySelectorAll<HTMLInputElement>('input[type="password"]');
                        void write(
                          () => {
                            fields.forEach((f) => {
                              f.value = "";
                            });
                            return connectWoocommerce(id, {
                              name,
                              storeUrl,
                              consumerKey: String(data.get("key")).trim(),
                              consumerSecret: String(data.get("secret")).trim(),
                              locationId: branch.id,
                            });
                          },
                          name +
                            " · " +
                            storeUrl +
                            "\n" +
                            t("Stock and fulfillment location", "স্টক ও ডেলিভারির শাখা") +
                            " · " +
                            branch.name +
                            " (#" +
                            branch.id +
                            ")\n" +
                            t(
                              "Connect this live store and enable order webhooks? Product export requires approval.",
                              "লাইভ স্টোর যুক্ত করে অর্ডার ওয়েবহুক চালু করবেন? পণ্য পাঠাতে আলাদা অনুমতি লাগবে।",
                            ),
                        );
                      }}
                    >
                      <p>
                        {t(
                          "In WooCommerce, open Settings → Advanced → REST API. Create a dedicated read/write key. Connecting enables order webhooks. Product export needs approval and customer sharing starts off.",
                          "WooCommerce থেকে Settings → Advanced → REST API-তে Read/Write কী তৈরি করুন। সংযোগ দিলে অর্ডার ওয়েবহুক চালু হবে। পণ্য পাঠাতে অনুমতি লাগবে এবং গ্রাহক সিঙ্ক বন্ধ থাকবে।",
                        )}
                      </p>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <label>
                          {t("Store name", "স্টোরের নাম")}
                          <input className={field} name="name" minLength={2} maxLength={120} required />
                        </label>
                        <label>
                          {t("Store URL", "স্টোরের ঠিকানা")}
                          <input
                            className={field}
                            type="url"
                            placeholder="https://shop.example.com"
                            name="url"
                            pattern="https://.+"
                            required
                          />
                        </label>
                        <label>
                          Consumer key
                          <input
                            className={field}
                            type="password"
                            name="key"
                            autoComplete="new-password"
                            minLength={10}
                            required
                          />
                        </label>
                        <label>
                          Consumer secret
                          <input
                            id="wc-secret"
                            className={field}
                            type="password"
                            name="secret"
                            autoComplete="new-password"
                            minLength={10}
                            required
                          />
                        </label>
                        <label>
                          {t("Stock and fulfillment location", "স্টক ও ডেলিভারির শাখা")}
                          <select
                            required
                            className={field}
                            name="location"
                            defaultValue={sources.length === 1 ? source.id : ""}
                          >
                            <option value="">{t("Choose a location", "শাখা বাছুন")}</option>
                            {sources.map((s) => (
                              <option value={s.id} key={s.id}>
                                {s.name} · {s.type}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <div className="flex flex-wrap gap-3">
                        <button className={primary} disabled={locked}>
                          {t("Verify and connect", "যাচাই করে যুক্ত করুন")}
                        </button>
                        <button
                          type="button"
                          disabled={locked}
                          className={secondary}
                          onClick={() => open(false)}
                        >
                          {t("Cancel", "বাতিল")}
                        </button>
                      </div>
                    </form>
                  )}
                  {blocked.sync && blocked.sync !== blocked.woo && issue(blocked.sync)}
                  {stores.map((s) => {
                    const website = s.platform === "custom_storefront",
                      connected = s.status === "connected",
                      disconnected = s.status === "disconnected";
                    const branch =
                      s.locationId === null ? source : sources.find((v) => v.id === s.locationId);
                    return (
                      <article
                        id={"connection-" + s.id}
                        tabIndex={-1}
                        className="space-y-3 scroll-mt-20 border-t border-slate-200 pt-4"
                        key={s.id}
                      >
                        <div className="flex flex-wrap gap-2 justify-between">
                          <h3 className={title}>{s.name}</h3>
                          <span
                            className={
                              "rounded-full px-3 py-0.5 text-xs font-medium leading-5 " +
                              (disconnected
                                ? "bg-slate-100"
                                : connected && !s.verificationPending && !s.lastProblem
                                  ? "bg-green-50 text-green-900"
                                  : "bg-amber-50 text-amber-950")
                            }
                          >
                            {disconnected
                              ? t("Disconnected", "বিচ্ছিন্ন")
                              : s.lastProblem || s.status === "error"
                                ? t("Needs attention", "সমস্যা আছে")
                                : connected && s.verificationPending
                                  ? t("Verify delivery", "ডেলিভারি যাচাই করুন")
                                  : connected
                                    ? t("Connected", "সংযুক্ত")
                                    : t("Paused", "স্থগিত")}
                          </span>
                        </div>
                        <p>
                          {website ? "API · #" + s.id + " · " : s.storeUrl && s.storeUrl + " · "}
                          {branch?.name ?? t("Check stock location", "স্টক শাখা দেখুন")}
                          <br />
                          {t("Last sync", "শেষ সিঙ্ক")} · {date(s.lastSyncAt)}
                        </p>
                        {connected && s.verificationPending && (
                          <p role="status">
                            {t(
                              "Exports are paused until a signed order arrives. Check both order webhooks in WooCommerce, send a test order, then refresh. An unmapped test order will need review.",
                              "স্বাক্ষরিত অর্ডার না আসা পর্যন্ত এক্সপোর্ট বন্ধ। WooCommerce-এ দুটি ওয়েবহুক দেখুন, টেস্ট অর্ডার পাঠিয়ে রিফ্রেশ করুন। অমিল পণ্য যাচাই করতে হবে।",
                            )}
                          </p>
                        )}
                        {!disconnected && (s.lastProblem || !connected) && (
                          <p>
                            {s.lastProblem && s.lastProblem + " · "}
                            {t(
                              "Check activity and WooCommerce access. If credentials changed, stop checkout, disconnect and connect again with a new key.",
                              "কার্যক্রম ও WooCommerce-এর অনুমতি দেখুন। কী বদলালে চেকআউট বন্ধ করে সংযোগ বিচ্ছিন্ন করুন এবং নতুন কী যুক্ত করুন।",
                            )}
                          </p>
                        )}
                        <div className="flex flex-wrap gap-2">
                          {!website &&
                            connected &&
                            !s.verificationPending &&
                            !blocked.sync &&
                            branch && (
                              <>
                                <button
                                  className={secondary}
                                  disabled={locked || form}
                                  onClick={() =>
                                    write(
                                      () => syncProducts(id, s.id),
                                      s.name +
                                        " · " +
                                        t(
                                          "Publish active products and update mapped prices? Check for existing products first to avoid duplicates.",
                                          "সক্রিয় পণ্য পাঠিয়ে দাম বদলাবেন? একই পণ্য আগে আছে কি না দেখুন।",
                                        ),
                                    )
                                  }
                                >
                                  {t("Publish products & prices", "পণ্য ও দাম পাঠান")}
                                </button>
                                <button
                                  className={secondary}
                                  disabled={locked || form}
                                  onClick={() =>
                                    write(
                                      () => syncStock(id, s.id),
                                      s.name +
                                        " · " +
                                        branch.name +
                                        " · " +
                                        t(
                                          "Replace WooCommerce stock quantities for matched products?",
                                          "মিল থাকা পণ্যের WooCommerce স্টক বদলাবেন?",
                                        ),
                                    )
                                  }
                                >
                                  {t("Sync stock", "স্টক সিঙ্ক")}
                                </button>
                              </>
                            )}
                          {!disconnected && (
                            <button
                              className={secondary + " text-red-800"}
                              disabled={locked || form}
                              onClick={() =>
                                write(
                                  () => disconnectIntegration(id, s.id),
                                  s.name +
                                    " · " +
                                    (website
                                      ? t(
                                          "Disconnect this website and suspend its API keys? Finish outstanding orders in the POS.",
                                          "ওয়েবসাইট বিচ্ছিন্ন করে তার API কী স্থগিত করবেন? বাকি অর্ডার POS-এ শেষ করুন।",
                                        )
                                      : t(
                                          "Stop order and stock sync? Disable checkout separately and finish outstanding orders. Revoke the integration key in WooCommerce.",
                                          "অর্ডার ও স্টক সিঙ্ক বন্ধ করবেন? আলাদাভাবে চেকআউট বন্ধ করুন, বাকি অর্ডার শেষ করুন ও WooCommerce কী বাতিল করুন।",
                                        )),
                                )
                              }
                            >
                              {t("Disconnect", "বিচ্ছিন্ন করুন")}
                            </button>
                          )}
                          {!website && disconnected && !blocked.woo && (
                            <button
                              className={secondary}
                              disabled={locked || form}
                              onClick={() => {
                                open(true);
                                document.getElementById("stores")?.scrollIntoView();
                              }}
                            >
                              {t("Reconnect with new credentials", "নতুন কী দিয়ে যুক্ত করুন")}
                            </button>
                          )}
                        </div>
                        {connected && !(website ? blocked.keys : blocked.sync) && branch && (
                          <StorePolicyEditor
                            key={"policy-" + access.verifiedAt}
                            business={id}
                            store={s}
                            sources={sources}
                            branch={branch.name}
                            locked={locked || form}
                            reload={reload}
                          />
                        )}
                        {connected && !website && (
                          <ConnectionCheck
                            key={"check-" + access.verifiedAt}
                            business={id}
                            site={s.id}
                          />
                        )}
                        {connected && (
                          <SyncMonitor
                            key={"sync-" + access.verifiedAt}
                            business={id}
                            site={s.id}
                            disabled={locked || form}
                          />
                        )}
                        {s.nightly && <NightlyReview run={s.nightly} />}
                        <StoreHistory store={s} />
                        <Activity key={access.verifiedAt} id={id} store={s} />
                      </article>
                    );
                  })}
                </>
              ))}
          </>
        )}
        {path === "api" && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="api" className={title}>
                {t("Custom website API", "নিজস্ব ওয়েবসাইট API")}
              </h2>
              <Link className={link} href="/developers">
                {t("Developer guide", "ডেভেলপার গাইড")}
              </Link>
            </div>
            <p>
              {t(
                "Start with a sandbox key and sample stock. Only a live key can place real orders. To rotate access, verify a replacement on your server before revoking the old key.",
                "পরীক্ষার জন্য স্যান্ডবক্স কী ও নমুনা স্টক দিয়ে শুরু করুন। লাইভ কী আসল অর্ডার করতে পারে। পুরোনো কী বাতিলের আগে নতুনটি যাচাই করুন।",
              )}
            </p>
            <div lang="en" className="flex flex-wrap items-center gap-x-4">
              <PdfLink slug="api-reference" label="API reference PDF" className={link+" inline-flex min-h-10 items-center gap-1"} />
              <GuideHelp topic="keys" />
            </div>
            {issue(blocked.keys)}
            {secret && (
              <div role="status" className="space-y-3 bg-amber-50 rounded-xl p-4 text-amber-950">
                <p>
                  {t(
                    "Save these now. The secret is shown once and belongs only on your server.",
                    "এখনই সংরক্ষণ করুন। সিক্রেট একবারই দেখাবে। শুধু সার্ভারে রাখুন।",
                  )}
                </p>
                <p>
                  Publishable key{" "}
                  <code className="block break-all select-all">{secret.publishableKey}</code>
                </p>
                <p>
                  Secret key <code className="block break-all select-all">{secret.secretKey}</code>
                </p>
                <button className={secondary} onClick={() => reveal(undefined)}>
                  {t("Dismiss secret", "সিক্রেট লুকান")}
                </button>
              </div>
            )}
            {access.manageKeys &&
              (!keys ? (
                <div>
                  {t(
                    "API keys unavailable. Previously issued keys may still work.",
                    "কী লোড হয়নি। আগের কী চালু থাকতে পারে।",
                  )}
                  {retry}
                </div>
              ) : (
                <>
                  {!blocked.keys && !form && !secret && (
                    <div className="flex flex-wrap gap-3">
                      <button
                        disabled={locked}
                        className={primary}
                        onClick={() => {
                          setSample(true);
                          open(true);
                        }}
                      >
                        {t("Create sandbox key", "স্যান্ডবক্স কী তৈরি করুন")}
                      </button>
                      <button
                        disabled={locked || !canIssueLive}
                        className={secondary}
                        onClick={() => {
                          setSample(false);
                          open(true);
                        }}
                      >
                        {t("Create API key", "API কী তৈরি করুন")} · {t("Live", "লাইভ")}
                      </button>
                      {!canIssueLive && (
                        <p className="text-sm">
                          {t(
                            "Ask the owner to assign all branches for this website before creating a live key.",
                            "লাইভ কী তৈরির আগে মালিককে এই ওয়েবসাইটের সব শাখার অনুমতি দিতে বলুন।",
                          )}
                        </p>
                      )}
                    </div>
                  )}
                  {form && !blocked.keys && (
                    <form
                      className="space-y-3 rounded-xl bg-slate-50 p-4"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget);
                        const target = String(f.get("website") ?? "");
                        const domain = String(f.get("domain")).trim().toLowerCase();
                        void write(
                          () =>
                            createStorefrontKey(id, {
                              name: String(f.get("name")).trim(),
                              scopes: [
                                "products:read",
                                "inventory:read",
                                ...(f.has("orders") || f.has("payments")
                                  ? ["orders:read", "orders:write"]
                                  : []),
                                ...(!sample && f.has("payments") ? ["payments:write"] : []),
                                ...(!sample && f.has("manageOrders") ? ["orders:manage"] : []),
                              ],
                              ...(!sample && target.startsWith("site-")
                                ? { integrationId: Number(target.slice(5)) }
                                : !sample && target.startsWith("new-")
                                  ? { newSiteLocationId: Number(target.slice(4)) }
                                  : {}),
                              expiresInDays: Number(f.get("duration")),
                              allowedDomains: domain ? [domain] : [],
                              ...(sample
                                ? { sandboxOnly: true }
                                : { acknowledgeLiveData: true as const }),
                            }),
                          undefined,
                          (result) => {
                            if (result.secretKey) reveal(result);
                          },
                        );
                      }}
                    >
                      {!sample && canIssueLive && (
                        <label className="block">
                          {t("Website and stock location", "ওয়েবসাইট ও স্টক শাখা")}
                          <select name="website" className={field} required={!access.sharedKeys}>
                            {access.sharedKeys ? (
                              <option value="">
                                {t(
                                  "Shared business access · default location",
                                  "ব্যবসার সাধারণ অ্যাক্সেস · মূল শাখা",
                                )}
                              </option>
                            ) : (
                              <option value="">
                                {t("Choose an assigned website", "অনুমোদিত ওয়েবসাইট বাছুন")}
                              </option>
                            )}
                            {websites.map((site) => (
                              <option key={site.id} value={"site-" + site.id}>
                                {site.name} · #{site.id}
                              </option>
                            ))}
                            {access.manageWoo &&
                              sources.map((branch) => (
                                <option key={branch.id} value={"new-" + branch.id}>
                                  {t("New website", "নতুন ওয়েবসাইট")} · {branch.name}
                                </option>
                              ))}
                          </select>
                          <span className="text-xs">
                            {t(
                              "Reuse the existing site when rotating keys. New websites use one store slot. Only owners can manage shared keys, which cover all shared orders.",
                              "কী বদলাতে আগের সাইট নির্বাচন করুন। নতুন সাইটে একটি স্লট লাগবে। সব সাধারণ অর্ডারের কী কেবল মালিক পরিচালনা করতে পারেন।",
                            )}
                          </span>
                        </label>
                      )}
                      <label className="block">
                        {t("Website or key name", "ওয়েবসাইট বা কী-এর নাম")}
                        <input
                          className={field}
                          id="api-key-name"
                          name="name"
                          required
                          minLength={2}
                          maxLength={120}
                        />
                      </label>
                      <label className="block">
                        {t(
                          "Allowed domain and subdomains for browser access (blank allows any domain)",
                          "ব্রাউজারের জন্য ডোমেইন ও সাবডোমেইন (খালি রাখলে সব ডোমেইন)",
                        )}
                        <input
                          className={field}
                          name="domain"
                          placeholder="shop.example.com"
                          pattern="[a-zA-Z0-9.\-]+[.][a-zA-Z]{2,}"
                          maxLength={253}
                        />
                      </label>
                      <label className="block">
                        {t("Expires in", "মেয়াদ")}
                        <select name="duration" className={field} defaultValue="90">
                          {[7, 30, 90, 180, 365].map((d) => (
                            <option key={d} value={d}>
                              {d} {t("days", "দিন")}
                            </option>
                          ))}
                        </select>
                      </label>
                      <p>{t("Includes catalog and inventory reads.", "পণ্য ও স্টক দেখার অনুমতি থাকবে।")}</p>
                      <label className="flex gap-2">
                        <input type="checkbox" name="orders" />
                        {t("Also read and place orders", "অর্ডার দেখা ও তৈরি করা")}
                      </label>
                      {!sample && canIssueLive && (
                        <label className="flex gap-2">
                          <input type="checkbox" name="payments" />
                          {t(
                            "Allow SSLCommerz sessions and order access. Choose a dedicated website and set its payment return address in Connected stores.",
                            "SSLCommerz পেমেন্ট ও অর্ডারের অনুমতি দিন। আলাদা ওয়েবসাইট বেছে নিয়ে সংযুক্ত স্টোরে পেমেন্টের ফেরত ঠিকানা দিন।",
                          )}
                        </label>
                      )}
                      {!sample && (
                        <label className="flex gap-2">
                          <input type="checkbox" name="manageOrders" />
                          {t(
                            "Allow the server to cancel pending orders, request returns and submit exchanges for review",
                            "ওয়েবসাইট সার্ভারকে অপেক্ষমাণ অর্ডার বাতিল, রিটার্ন ও বিনিময়ের অনুরোধ করার অনুমতি দিন",
                          )}
                        </label>
                      )}
                      {sample ? (
                        <p className="rounded-lg bg-sky-50 p-3 text-sky-950">
                          {t(
                            "Sandbox only. Sample variant 1 has 10 units at BDT 250. Use a fictional customer name only. No real orders, charges or messages.",
                            "শুধু স্যান্ডবক্স। নমুনা ভ্যারিয়েন্ট ১-এর দাম ২৫০ টাকা এবং স্টক ১০টি। কাল্পনিক নাম ব্যবহার করুন। কোনো আসল অর্ডার বা পেমেন্ট হবে না।",
                          )}
                        </p>
                      ) : (
                        <label className="flex gap-2 font-medium text-amber-950">
                          <input type="checkbox" required />
                          {t(
                            "I understand this uses live data. Orders can reserve real stock.",
                            "আমি বুঝেছি এটি লাইভ তথ্য। অর্ডারে আসল স্টক আটকে যেতে পারে।",
                          )}
                        </label>
                      )}
                      <div className="flex flex-wrap gap-3">
                        <button className={primary} disabled={locked}>
                          {sample
                            ? t("Issue sandbox key", "স্যান্ডবক্স কী নিন")
                            : t("Issue live key", "লাইভ কী তৈরি করুন")}
                        </button>
                        <button
                          type="button"
                          disabled={locked}
                          className={secondary}
                          onClick={() => open(false)}
                        >
                          {t("Cancel", "বাতিল")}
                        </button>
                      </div>
                    </form>
                  )}
                  {!keys.length && <p>{t("No keys issued yet.", "কোনো কী তৈরি হয়নি।")}</p>}
                  {keys.map((k) => {
                    const expiredKey =
                      k.expiresAt && Date.parse(k.expiresAt) <= Date.parse(access.verifiedAt);
                    return (
                      <article
                        key={k.id}
                        id={"api-key-" + k.id}
                        tabIndex={-1}
                        className="scroll-mt-20 border-t border-slate-200 pt-4 space-y-2"
                      >
                        <h3 className={title}>
                          {k.name}
                          {k.integrationId ? " · #" + k.integrationId : ""} ·{" "}
                          {k.revokedAt
                            ? t("Revoked", "বাতিল")
                            : expiredKey
                              ? t("Expired", "মেয়াদ শেষ")
                              : k.suspendedAt
                                ? t("Paused", "স্থগিত")
                                : k.sandboxOnly
                                  ? t("Sandbox", "স্যান্ডবক্স")
                                  : k.environment === "live"
                                    ? t("Live", "লাইভ")
                                    : t("Live data · legacy key", "লাইভ তথ্য · পুরোনো কী")}
                        </h3>
                        <code className="break-all">{k.publishableKey}</code>
                        <p>
                          {k.scopes.join(" · ")}
                          <br />
                          {t("Browser access", "ব্রাউজার থেকে ব্যবহার")} ·{" "}
                          {k.allowedDomains?.join(", ") || t("All domains", "সব ডোমেইন")}
                          <br />
                          {t("Last used", "শেষ ব্যবহার")} · {date(k.lastUsedAt)} ·{" "}
                          {t("Expires", "মেয়াদ শেষ")} · {date(k.expiresAt)}
                        </p>
                        <div className="rounded-xl bg-slate-50 p-3 text-sm">
                          <p>
                            {t("Requests recorded", "মোট অনুরোধ")} ·{" "}
                            {k.requestCount.toLocaleString(bn ? "bn-BD" : "en-GB")}
                          </p>
                          {!!k.minuteLimit && k.minuteHits !== undefined && !k.revokedAt && (
                            <>
                              <label>
                                {t("Shared minute limit", "প্রতি মিনিটের যৌথ সীমা")} · {k.minuteHits} /{" "}
                                {k.minuteLimit}
                                <progress
                                  className="block h-2 w-full accent-indigo-700"
                                  max={k.minuteLimit}
                                  value={Math.min(k.minuteHits, k.minuteLimit)}
                                />
                              </label>
                              <p>
                                {t(
                                  "Both keys share this window. Refresh for current usage.",
                                  "দুই কী একই সীমা ব্যবহার করে। বর্তমান ব্যবহার দেখতে রিফ্রেশ করুন।",
                                )}
                              </p>
                              {k.resetsAt && (
                                <p>
                                  {t("Resets at", "সীমা রিসেট")} ·{" "}
                                  {new Date(k.resetsAt).toLocaleTimeString(bn ? "bn-BD" : "en-GB")}
                                </p>
                              )}
                              {k.minuteHits >= k.minuteLimit && (
                                <p className="text-amber-900">
                                  {t(
                                    "Limit reached. Follow Retry-After before resending.",
                                    "সীমা শেষ। আবার পাঠানোর আগে Retry-After অনুযায়ী অপেক্ষা করুন।",
                                  )}
                                </p>
                              )}
                            </>
                          )}
                        </div>
                        {!k.revokedAt && (
                          <div className="flex flex-wrap gap-2">
                            {k.sandboxOnly && !blocked.keys && (
                              <button
                                className={secondary}
                                disabled={locked || form}
                                onClick={() =>
                                  write(
                                    () => resetSandbox(id, k.id),
                                    k.name +
                                      " · " +
                                      t(
                                        "Clear all sample orders and restore ten sample units?",
                                        "সব নমুনা অর্ডার মুছে স্টক ১০টি করবেন?",
                                      ),
                                  )
                                }
                              >
                                {t("Reset sandbox", "স্যান্ডবক্স রিসেট")}
                              </button>
                            )}
                            {k.suspendedAt && !expiredKey && !blocked.keys && (
                              <button
                                className={secondary}
                                disabled={locked || form}
                                onClick={() =>
                                  write(
                                    () => resumeStorefrontKey(id, k.id),
                                    k.name +
                                      " · " +
                                      t(
                                        "Resume live access with the same permissions?",
                                        "একই অনুমতি দিয়ে লাইভ কী চালু করবেন?",
                                      ),
                                  )
                                }
                              >
                                {t("Resume", "চালু করুন")}
                              </button>
                            )}
                            <button
                              className={secondary + " text-red-800"}
                              disabled={locked || form}
                              onClick={() =>
                                write(
                                  () => revokeStorefrontKey(id, k.id),
                                  k.name +
                                    " · " +
                                    t(
                                      "Permanently revoke access? Sites using this key will stop working immediately.",
                                      "স্থায়ীভাবে বাতিল করবেন? এই কী ব্যবহারকারী সাইট এখনই কাজ বন্ধ করবে।",
                                    ),
                                )
                              }
                            >
                              {t("Revoke", "বাতিল করুন")}
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </>
              ))}
          </>
        )}
      </section>
      <section className={panel}>
        <div className="flex flex-wrap justify-between gap-2">
          <h2 className={title}>
            {t("Outgoing webhooks", "আউটগোয়িং ওয়েবহুক")} · {count(quotas.webhooks)}
          </h2>
          <Link className={link} href="/account/webhooks">
            {t("Manage webhooks", "ওয়েবহুক দেখুন")}
          </Link>
        </div>
        <p className="mt-2 text-sm text-slate-600">{t("Send signed updates to an external website. WooCommerce order imports and stock exports use the existing store connection.","বাইরের ওয়েবসাইটে স্বাক্ষরিত তথ্য পাঠান। WooCommerce অর্ডার ও স্টকের জন্য আলাদা ওয়েবহুক লাগে না।")}</p>
        {hooks&&<div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
        <strong>{hooks.active} {t("active","সক্রিয়")}</strong>
        <span>{hooks.delivered+hooks.failed?(100*hooks.delivered/(hooks.delivered+hooks.failed)).toFixed(1)+"%":"—"} {t("successful · 24h","সফল · ২৪ ঘণ্টা")}</span>
        {hooks.issues>0&&<Link className={link} href="/account/webhooks?review=failures">{t("Review endpoints needing attention","সমস্যাযুক্ত সংযোগ দেখুন")} ({hooks.issues})</Link>}</div>}
        {issue(blocked.webhooks)}
      </section>
      <footer className="flex flex-wrap gap-4">
        <Link className={link} href="/account/orders">
          {t("Review orders", "অর্ডার দেখুন")}
        </Link>
        <Link className={link} href="/account/business-operations">
          {t("Business operations", "ব্যবসা পরিচালনা")}
        </Link>
        <Link className={link} href="/account/support">
          {t("Get help", "সাহায্য নিন")}
        </Link>
      </footer>
    </main>
  );
}

function ConnectionCheck({ business, site }: { business: number; site: number }) {
  const bn = useBn(),
    t = (en: string, local: string) => (bn ? local : en);
  const [report, set] = useState<StoreHealth | null>();
  const [busy, wait] = useState(false);
  const names: Record<string, string> = {
    orders: t("Read orders", "অর্ডার পড়া"),
    products: t("Read products", "পণ্য পড়া"),
    "order.created": t("New order webhook", "নতুন অর্ডার ওয়েবহুক"),
    "order.updated": t("Order updates webhook", "অর্ডার আপডেট ওয়েবহুক"),
    signature: t("Signed delivery received", "স্বাক্ষরিত বার্তা পাওয়া গেছে"),
  };
  return (
    <section className="space-y-2 text-sm">
      <button
        type="button"
        disabled={busy}
        className={secondary}
        onClick={async () => {
          wait(true);
          set(undefined);
          const result = await checkStore(business, site);
          set(result.ok ? result.data : null);
          wait(false);
        }}
      >
        {busy
          ? t("Checking…", "যাচাই চলছে…")
          : t("Check WooCommerce connection", "WooCommerce সংযোগ যাচাই")}
      </button>
      <div aria-live="polite">
        {report === null && (
          <p>
            {t(
              "Check your access and network, then try again.",
              "অনুমতি ও ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।",
            )}
          </p>
        )}
        {report && (
          <div className="space-y-2 rounded-xl bg-slate-50 p-3">
            <p>
              {t("Checked", "যাচাইয়ের সময়")}{" "}
              {new Date(report.checkedAt).toLocaleString(bn ? "bn-BD" : "en-GB")}
            </p>
            <ul>
              {report.checks.map(({ key, ok }) => (
                <li key={key} className={ok ? "text-emerald-800" : "text-amber-900"}>
                  {ok ? "✓ " : "⚠ "}
                  {names[key]}
                  {!ok &&
                    " — " +
                      (key === "signature"
                        ? t(
                            "Send a test order and check the public callback.",
                            "একটি পরীক্ষামূলক অর্ডার দিন এবং কলব্যাক ঠিকানা যাচাই করুন।",
                          )
                        : key.startsWith("order.")
                          ? t(
                              "Check the active topic and delivery URL in WooCommerce → Settings → Advanced → Webhooks.",
                              "WooCommerce → Settings → Advanced → Webhooks-এ বিষয় ও ডেলিভারি ঠিকানা দেখুন।",
                            )
                          : t(
                              "Check site access and API key permissions.",
                              "সাইট ও API কী-এর অনুমতি যাচাই করুন।",
                            ))}
                </li>
              ))}
            </ul>
            <p>
              {t(
                "This check reads store settings. Test an order and a product export in staging to verify writes.",
                "এটি স্টোরের সেটিংস পড়ে। স্টেজিংয়ে অর্ডার ও পণ্য পাঠিয়ে যাচাই করুন।",
              )}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

function SyncEntry({ row: r, bn }: { row: SyncLog; bn: boolean }) {
  const t = (en: string, bd: string) => (bn ? bd : en);
  const flow =
    r.direction === "push"
      ? t("To store", "স্টোরে পাঠানো")
      : r.direction === "pull"
        ? t("From store", "স্টোর থেকে আনা")
        : r.direction === "webhook"
          ? t("Store notification", "স্টোরের বিজ্ঞপ্তি")
          : t("Connection", "সংযোগ");
  const status =
    r.status === "success"
      ? t("Completed", "সম্পন্ন")
      : r.status === "error"
        ? t("Needs attention", "সমস্যা আছে")
        : r.status === "skipped"
          ? t("Skipped", "এড়ানো হয়েছে")
          : t("Review details", "বিস্তারিত দেখুন");
  function guidance() {
    switch (r.jobType) {
      case "refund_review":
      case "payment_review":
      case "refund_sync":
        return t(
          "Check the original transaction in WooCommerce and the payment provider before retrying. Avoid a duplicate payment or refund.",
          "আবার চেষ্টা করার আগে WooCommerce ও পেমেন্ট সেবায় মূল লেনদেন যাচাই করুন। একই টাকা দুবার নেবেন বা ফেরত দেবেন না।",
        );
      case "product_push":
      case "stock_push":
      case "price_push":
        return t(
          "Compare the SKU and variation in both catalogs. Check the stock location and review any conflicts before retrying.",
          "দুই ক্যাটালগে SKU ও ভ্যারিয়েশন মিলিয়ে নিন। আবার চেষ্টা করার আগে স্টকের শাখা ও অমিল যাচাই করুন।",
        );
      case "nightly_check":
        return t("Open Nightly check to review the differences.", "অমিল দেখতে রাতের যাচাই খুলুন।");
      case "connect":
      case "webhook_register":
        return t(
          "Check the store URL and read/write key permissions in WooCommerce.",
          "WooCommerce-এ স্টোরের ঠিকানা ও কী-এর Read/Write অনুমতি দেখুন।",
        );
      case "order_review":
      case "order_webhook":
      case "order_webhook_retry":
      case "order_reconcile":
        return t(
          "Match the store order number with online orders before importing again.",
          "আবার আমদানির আগে অনলাইন অর্ডারে স্টোরের অর্ডার নম্বর মিলিয়ে নিন।",
        );
      default:
        return t(
          "Review the details and check the store connection.",
          "বিস্তারিত দেখুন ও স্টোরের সংযোগ যাচাই করুন।",
        );
    }
  }
  return (
    <li className="break-words border-b border-slate-200 py-2 last:border-0">
      <strong>
        {syncTaskName(r.jobType, bn)} · {status}
      </strong>
      <p>
        {flow} · {new Date(r.createdAt).toLocaleString(bn ? "bn-BD" : "en-GB")}
      </p>
      {r.status === "error" && <p className="text-amber-950">{guidance()}</p>}
      {r.message && (
        <details>
          <summary className="cursor-pointer">{t("Technical details", "কারিগরি বিবরণ")}</summary>
          <p className="break-all">{r.message}</p>
        </details>
      )}
    </li>
  );
}

function Activity({ id, store }: { id: number; store: Integration }) {
  const bn = useBn();
  const [rows, set] = useState<SyncLog[]>();
  const [failed, fail] = useState(false);
  const [busy, wait] = useState(false);
  async function load() {
    wait(true);
    fail(false);
    const result = await fetchSyncLogs(id, store.id);
    wait(false);
    if (result.ok) set(result.data);
    else fail(true);
  }
  return (
    <div className="space-y-2">
      <button className={link} onClick={load} disabled={busy}>
        {busy ? (bn ? "লোড হচ্ছে…" : "Loading…") : bn ? "সিঙ্কের ইতিহাস দেখুন" : "Check sync activity"} ·{" "}
        {store.name}
      </button>
      {failed ? (
        <p role="alert">
          {bn ? "কার্যক্রম লোড হয়নি। আবার চেষ্টা করুন।" : "Activity unavailable. Check again."}
        </p>
      ) : (
        rows && (
          <ul aria-live="polite" className="max-h-64 overflow-auto rounded-xl bg-slate-50 p-3">
            {!rows.length && <li>{bn ? "এখনও সিঙ্ক হয়নি।" : "No activity yet."}</li>}
            {rows.map((row) => (
              <SyncEntry key={row.id} row={row} bn={bn} />
            ))}
          </ul>
        )
      )}
    </div>
  );
}
