"use client";
import { useEffect, useState, useRef, useCallback } from "react";
import { useBn } from "../locale";
import { queueStatus, retryTask, type SyncQueue } from "@/lib/api/integrations";

export function syncTaskName(kind: string, bn: boolean) {
  const t = (en: string, bd: string) => (bn ? bd : en);
  const actions: Record<string, string> = {
    stock_push: t("Stock", "মজুত"),
    price_push: t("Prices", "দাম"),
    customer_push: t("Customers", "ক্রেতা"),
    product_push: t("Products", "পণ্য"),
    nightly_check: t("Nightly review", "রাতের যাচাই"),
    order_reconcile: t("Order check", "অর্ডার যাচাই"),
    order_webhook_retry: t("Order import", "অর্ডার আমদানি"),
    refund_sync: t("Refund", "রিফান্ড"),

    order_webhook: t("Order update", "অর্ডার আপডেট"),
    connect: t("Store connection", "স্টোর সংযোগ"),
    disconnect: t("Store disconnection", "স্টোর বিচ্ছিন্নকরণ"),
    webhook_register: t("Enable order notifications", "অর্ডারের বিজ্ঞপ্তি চালু"),
    webhook_cleanup: t("Remove order notifications", "অর্ডারের বিজ্ঞপ্তি বন্ধ"),
    order_review: t("Order review", "অর্ডার পর্যালোচনা"),
    payment_review: t("Payment review", "পেমেন্ট যাচাই"),
    refund_review: t("Refund review", "রিফান্ড যাচাই"),
    entitlement: t("Plan access", "প্ল্যানের সুবিধা"),
  };
  return Object.hasOwn(actions, kind) ? actions[kind] : t("Store activity", "স্টোরের কার্যক্রম");
}

export function SyncMonitor({
  business,
  site,
  disabled,
}: {
  business: number;
  site: number;
  disabled: boolean;
}) {
  const bn = useBn(),
    t = (en: string, bd: string) => (bn ? bd : en);
  const [open, toggle] = useState(false),
    [report, set] = useState<SyncQueue | null>(),
    [busy, wait] = useState(false),
    [notice, say] = useState("");
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++version.current;
    const result = await queueStatus(business, site);
    if (version.current === id) set(result.ok ? result.data : null);
  }, [business, site]);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 30000);
    return () => {
      clearInterval(timer);
    };
  }, [open, refresh]);
  const state: Record<string, string> = {
    running: t("Running", "চলছে"),
    queued: t("Queued", "অপেক্ষায়"),
    dead: t("Failed", "ব্যর্থ"),
  };
  const date = (s: string) => new Date(s).toLocaleString(bn ? "bn-BD" : "en-GB");
  return (
    <div className="space-y-2 text-sm">
      <button
        className="font-medium text-indigo-700 underline"
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            set(undefined);
            void refresh();
          }
          if (open) version.current++;
          toggle(!open);
        }}
      >
        {open ? t("Hide sync queue", "সিঙ্ক তালিকা লুকান") : t("Monitor sync queue", "সিঙ্ক তালিকা দেখুন")}
      </button>
      {open && (
        <div className="space-y-3 rounded-xl border p-3">
          <p>
            {t("Refreshes every 30 seconds while visible", "খোলা থাকলে প্রতি ৩০ সেকেন্ডে হালনাগাদ হয়")} ·{" "}
            <button className="underline" onClick={refresh}>
              {t("Refresh", "হালনাগাদ")}
            </button>
          </p>
          {report === null ? (
            <p role="alert">
              {t(
                "Queue unavailable. Check your access or connection.",
                "তালিকা পাওয়া যায়নি। অনুমতি বা সংযোগ যাচাই করুন।",
              )}
            </p>
          ) : !report ? (
            <p>{t("Loading…", "লোড হচ্ছে…")}</p>
          ) : (
            <>
              <p>{date(report.checkedAt)}</p>
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  [t("Queued", "অপেক্ষায়"), report.counts.queued],
                  [t("Running", "চলছে"), report.counts.running],
                  [t("Completed · 24h", "সম্পন্ন · ২৪ ঘণ্টা"), report.counts.completed],
                  [t("Failed · 24h", "ব্যর্থ · ২৪ ঘণ্টা"), report.counts.failed],
                ].map(([label, n]) => (
                  <div key={label} className="rounded-md bg-slate-50 p-2">
                    <dt>{label}</dt>
                    <dd className="text-lg font-semibold">{n}</dd>
                  </div>
                ))}
              </dl>
              {!!report.counts.delayed && (
                <p role="alert" className="text-amber-900">
                  {report.counts.delayed} ·{" "}
                  {t(
                    "Overdue. Ask the administrator to check background workers.",
                    "দেরি হচ্ছে। অ্যাডমিনকে ব্যাকগ্রাউন্ড ওয়ার্কার যাচাই করতে বলুন।",
                  )}
                </p>
              )}
              {!!report.reviews.length && (
                <div className="rounded-lg bg-amber-50 p-3">
                  <p>
                    {t(
                      "Check the SKU, category and existing WooCommerce listing before retrying. To skip a product, exclude it in catalog settings.",
                      "আবার চেষ্টা করার আগে SKU, ক্যাটাগরি ও WooCommerce পণ্য যাচাই করুন। বাদ দিতে ক্যাটালগ সেটিংস ব্যবহার করুন।",
                    )}
                  </p>
                  {report.reviews.map((p) => (
                    <p key={p.id}>
                      #{p.id} · {p.name}
                    </p>
                  ))}
                </div>
              )}
              <ul className="max-h-72 divide-y overflow-auto">
                {report.jobs.map((job) => (
                  <li key={job.id} className="space-y-1 py-2">
                    <p>
                      #{job.id} · {syncTaskName(job.kind, bn)} · {state[job.status] ?? job.status}
                    </p>
                    <p>
                      {job.status === "queued"
                        ? t("Scheduled", "নির্ধারিত") + " " + date(job.nextAttemptAt)
                        : date(job.updatedAt)}{" "}
                      · {t("Failures", "ব্যর্থতা")} {job.attempts}
                    </p>
                    {job.retryable ? (
                      <button
                        className="rounded-lg border px-3 py-2 text-indigo-800 disabled:opacity-50"
                        disabled={busy || disabled}
                        onClick={async () => {
                          wait(true);
                          say("");
                          try {
                            const result = await retryTask(business, site, job.id);
                            say(
                              result.ok
                                ? t("Queued for processing", "তালিকায় যুক্ত হয়েছে")
                                : t(
                                    "Retry unavailable. Review activity.",
                                    "আবার চেষ্টা করা যায়নি। ইতিহাস দেখুন।",
                                  ),
                            );
                            await refresh();
                          } finally {
                            wait(false);
                          }
                        }}
                      >
                        {t("Retry task", "আবার চেষ্টা করুন")} #{job.id}
                      </button>
                    ) : (
                      job.status === "dead" && (
                        <p>
                          {job.kind === "refund_sync"
                            ? t("Check the remote refund before acting.", "আগে রিমোট রিফান্ড যাচাই করুন।")
                            : t("Check sync history and current settings.", "ইতিহাস ও সেটিংস দেখুন।")}
                        </p>
                      )
                    )}
                  </li>
                ))}
              </ul>
              <p role="status">{notice}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
