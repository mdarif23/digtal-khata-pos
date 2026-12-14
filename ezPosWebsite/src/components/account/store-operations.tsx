"use client";
import { SyncHistory } from "./sync-history";
import { useState } from "react";
import type { Integration } from "@/lib/api/integrations";
import { useBn } from "../locale";
import { syncTaskName } from "./sync-monitor";

const audit: Record<string, [string, string]> = {
  "integration.connected": ["Connected store", "স্টোর যুক্ত"],
  "integration.disconnected": ["Disconnected store", "স্টোর বিচ্ছিন্ন"],
  "integration.retry": ["Retried a sync task", "সিঙ্ক আবার শুরু"],
  "integration.payment_recheck": ["Rechecked payment", "পেমেন্ট পুনরায় যাচাই"],
  "integration.merchant_account_created": ["Configured merchant account", "মার্চেন্ট অ্যাকাউন্ট সেটআপ"],
  "integration.policy": ["Updated store settings", "স্টোর সেটিংস পরিবর্তন"],
  "integration.stock_requested": ["Requested stock sync", "স্টক সিঙ্কের অনুরোধ"],
  "integration.products_requested": ["Requested product export", "পণ্য পাঠানোর অনুরোধ"],
};
export function StoreHistory({ store }: { store: Integration }) {
  const bn = useBn();
  if (!store.changes?.length) return null;
  return (
    <details className="rounded-xl bg-slate-50 p-3">
      <summary className="cursor-pointer font-medium">
        {bn ? "সাম্প্রতিক পরিবর্তন" : "Recent changes"} · {store.changes.length}
      </summary>
      <ol className="divide-y">
        {store.changes.map((row) => (
          <li key={row.id} className="py-2">
            {audit[row.action]?.[bn ? 1 : 0] ?? (bn ? "সেটিংস পরিবর্তন" : "Settings changed")} ·{" "}
            {row.actor ? (bn ? "কর্মী" : "User") + " #" + row.actor : bn ? "সিস্টেম" : "System"}
            <p className="text-xs text-slate-600">
              {new Date(row.at).toLocaleString(bn ? "bn-BD" : "en-GB")} · #{row.id}
            </p>
          </li>
        ))}
      </ol>
    </details>
  );
}
const money = /^(gateway_|capture_|payment_|refund_|excess_refund|provider_)/;
const goods =
  /^(stock|price|sku|duplicate_mapping|listing_missing|missing_or_expired_hold|incomplete_publication)/;
export function StoreOperations({
  stores,
  disabled,
  review,
  asOf,
  frequency,
  setFrequency,
  stale,
  refreshing,
}: {
  frequency: number;
  setFrequency: (seconds: number) => void;
  stale: boolean;
  refreshing: boolean;
  stores: Integration[];
  disabled: boolean;
  review: (id: number) => void;
  asOf: string;
}) {
  const bn = useBn(),
    t = (en: string, bd: string) => (bn ? bd : en);
  const [alerts, setAlerts] = useState("all");
  const [filter, set] = useState("all");
  const entries = stores
    .filter((s) => s.status !== "disconnected")
    .map((s) => {
      const q = s.operations,
        run = s.nightly,
        groups = new Set<string>();
      const issues: string[] = [];
      function add(key: string, text: string) {
        groups.add(key);
        issues.push(text);
      }
      if (s.status !== "connected" || s.verificationPending)
        add("sync", s.status === "paused" ? t("Paused", "স্থগিত") : t("Check connection", "সংযোগ দেখুন"));
      if (!q) add("sync", t("Queue status unavailable", "সিঙ্কের অবস্থা পাওয়া যায়নি"));
      if (q?.failed) add("sync", t("Failed in 24h", "২৪ ঘণ্টায় ব্যর্থ") + " · " + q.failed);
      if (q?.delayed) add("sync", t("Delayed", "বিলম্বিত") + " · " + q.delayed);
      if (q?.orders) add("orders", t("Unlinked orders", "সংযোগহীন অর্ডার") + " · " + q.orders);
      if (s.lastProblem)
        add(
          money.test(s.lastProblem)
            ? "payment"
            : goods.test(s.lastProblem)
              ? "stock"
              : s.lastProblem.startsWith("order")
                ? "orders"
                : "sync",
          syncTaskName(s.lastProblem, bn),
        );
      if (!run || run.currentCycle === false)
        add("sync", t("Current check pending", "বর্তমান যাচাই বাকি"));
      else if (run.status === "review") {
        const counts = Object.entries(run.summary.counts ?? {});
        if (!counts.length) add("sync", t("Review nightly check", "রাতের যাচাই দেখুন"));
        for (const [key, count] of counts)
          if (count > 0)
            groups.add(
              money.test(key)
                ? "payment"
                : goods.test(key)
                  ? "stock"
                  : key.includes("order") || key.includes("exchange") || key === "split_total"
                    ? "orders"
                    : "sync",
            );
        issues.push(
          t("Nightly issues", "রাতের যাচাইয়ে সমস্যা") + " · " + (run.summary.issues ?? counts.length),
        );
      } else if (run.status !== "passed")
        add(
          "sync",
          run.status === "failed"
            ? t("Check failed", "যাচাই ব্যর্থ")
            : t("Check incomplete", "যাচাই অসম্পূর্ণ"),
        );
      return { s, q, issues, groups };
    })
    .sort(
      (a, b) =>
        Number(b.groups.has("payment")) - Number(a.groups.has("payment")) ||
        b.issues.length - a.issues.length,
    );
  if (!entries.length) return null;
  const filters = [
    ["all", t("All stores", "সব স্টোর")],
    ["payment", t("Payments", "পেমেন্ট")],
    ["orders", t("Orders", "অর্ডার")],
    ["stock", t("Inventory", "মজুত")],
    ["sync", t("Connection & sync", "সংযোগ ও সিঙ্ক")],
  ];
  const warnings = entries.filter((e) =>
    alerts === "payment" ? e.groups.has("payment") : e.issues.length > 0,
  ).length;
  const visible = entries.filter((e) => filter === "all" || e.groups.has(filter));
  return (
    <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-wrap justify-between gap-2">
        <h2 className="font-semibold text-base text-slate-950">
          {t("Store operations", "স্টোর পরিচালনা")}
        </h2>
        <span>
          {t("Snapshot", "তথ্য নেওয়া হয়েছে")} · {new Date(asOf).toLocaleString(bn ? "bn-BD" : "en-GB")}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label>
          {t("Check stores", "স্টোর যাচাই")}{" "}
          <select
            className="rounded-lg border p-2"
            value={frequency}
            onChange={(e) => setFrequency(Number(e.target.value))}
          >
            <option value={60}>{t("Every minute", "প্রতি মিনিটে")}</option>
            <option value={300}>{t("Every 5 minutes", "প্রতি ৫ মিনিটে")}</option>
            <option value={0}>{t("Manually", "নিজে যাচাই করব")}</option>
          </select>
        </label>
        <label>
          {t("Page alerts", "পাতায় সতর্কতা")}{" "}
          <select
            className="rounded-lg border p-2"
            value={alerts}
            onChange={(e) => setAlerts(e.target.value)}
          >
            <option value="all">{t("All issues", "সব সমস্যা")}</option>
            <option value="payment">{t("Payments only", "শুধু পেমেন্ট")}</option>
            <option value="off">{t("Off", "বন্ধ")}</option>
          </select>
        </label>
      </div>
      <p className="text-xs text-slate-600">
        {t(
          "These settings apply while this page is open. Checks pause when hidden or during setup.",
          "এই পাতা খোলা থাকলে সেটিংস কার্যকর। পাতা আড়ালে বা সেটআপ চললে যাচাই থামবে।",
        )}
      </p>
      {stale ? (
        <p role="alert" className="text-amber-900">
          {t(
            "Update failed. Showing the previous snapshot. Refresh before taking action.",
            "হালনাগাদ ব্যর্থ। আগের তথ্য দেখানো হচ্ছে। ব্যবস্থা নেওয়ার আগে রিফ্রেশ করুন।",
          )}
        </p>
      ) : (
        <p role="status">
          {refreshing ? (
            t("Checking stores…", "স্টোর যাচাই চলছে…")
          ) : alerts !== "off" && warnings > 0 ? (
            <span className="font-medium text-amber-900">
              {alerts === "payment"
                ? t("Stores with payment alerts", "পেমেন্ট সতর্কতাযুক্ত স্টোর")
                : t("Stores needing attention", "যাচাই প্রয়োজন এমন স্টোর")}{" "}
              · {warnings}
            </span>
          ) : null}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {filters.map(([key, title]) => (
          <button
            className="rounded-lg border px-3 py-2 aria-pressed:bg-slate-900 aria-pressed:text-white"
            key={key}
            aria-pressed={filter === key}
            onClick={() => set(key)}
          >
            {title} · {entries.filter((e) => key === "all" || e.groups.has(key)).length}
          </button>
        ))}
      </div>
      <div className={visible.length > 3 ? "divide-y lg:max-h-[36rem] lg:overflow-auto" : "divide-y"}>
        {!visible.length && (
          <p>{t("No matching alerts in this snapshot.", "এই তালিকায় কোনো সতর্কতা নেই।")}</p>
        )}
        {visible.map(({ s, q, issues, groups }) => (
          <div key={s.id} className="space-y-2 py-3">
            <div className="flex flex-wrap justify-between gap-2">
              <strong>
                {s.name} · #{s.id}
              </strong>
              <button
                disabled={disabled}
                onClick={() => review(s.id)}
                className="font-medium text-indigo-700 underline disabled:opacity-50"
              >
                {t("Investigate", "বিস্তারিত দেখুন")} · #{s.id}
              </button>
            </div>
            {q && (
              <p>
                {t("Waiting", "অপেক্ষায়")} · {q.queued} / {t("Running", "চলছে")} · {q.running}
              </p>
            )}
            {issues.length ? (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-amber-950">{issues.join(" · ")}</div>
            ) : (
              <p className="text-green-800">{t("No reported issues", "কোনো সমস্যা জানা যায়নি")}</p>
            )}
            {groups.has("payment") && (
              <p>
                {t(
                  "Compare the order and bank reference before rechecking a payment. Never repeat an uncertain refund.",
                  "পেমেন্ট যাচাইয়ের আগে অর্ডার ও ব্যাংক রেফারেন্স মেলান। অনিশ্চিত রিফান্ড আবার করবেন না।",
                )}
              </p>
            )}
            {groups.has("orders") && (
              <p>
                {t(
                  "Match the store order number before importing again.",
                  "আবার আমদানির আগে স্টোরের অর্ডার নম্বর মেলান।",
                )}
              </p>
            )}
            <SyncHistory store={s} asOf={asOf} stale={stale} />
            {groups.has("stock") && (
              <p>
                {t(
                  "Check variant IDs, stock holds and the branch buffer before exporting.",
                  "পাঠানোর আগে ভ্যারিয়েন্ট, সংরক্ষিত স্টক ও শাখার বাফার মিলিয়ে নিন।",
                )}
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
