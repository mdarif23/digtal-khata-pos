"use client";
import type { Integration } from "@/lib/api/integrations";
import { useBn } from "../locale";
import { syncTaskName } from "./sync-monitor";

export function diagnostic(store: Integration, asOf: string) {
  const { queued, running, failed, delayed, orders } = store.operations ?? {};
  return {
    storeId: store.id,
    asOf,
    status: store.status,
    queue: { queued, running, failed, delayed, orders },
    daily: store.trend?.map(({ day, ok, failed }) => ({ day, ok, failed })),
    incidents: store.incidents?.map(({ id, kind, at }) => ({ id, kind, at })),
    nightly: store.nightly && {
      day: store.nightly.day,
      status: store.nightly.status,
      issues: store.nightly.summary.issues,
    },
  };
}

export function SyncHistory({
  store,
  asOf,
  stale,
}: {
  store: Integration;
  asOf: string;
  stale: boolean;
}) {
  const bn = useBn();
  const t = (en: string, bd: string) => (bn ? bd : en);
  if (!store.trend?.length) return null;
  const max = Math.max(1, ...store.trend.map((r) => r.ok + r.failed));
  function download() {
    const file = new Blob([JSON.stringify(diagnostic(store, asOf), null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    const url = URL.createObjectURL(file);
    a.href = url;
    a.download = "store-" + store.id + "-diagnostics.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <details className="rounded-xl bg-slate-50 p-3 text-sm">
      <summary className="cursor-pointer font-medium text-indigo-800">
        {t("Sync history · 7 days", "সিঙ্কের ইতিহাস · ৭ দিন")}
      </summary>
      <p className="my-2">
        {t(
          "Log entries by Dhaka date, including retries. Today is still in progress.",
          "ঢাকার তারিখ অনুযায়ী লগ, পুনরায় চেষ্টা সহ। আজকের হিসাব চলছে।",
        )}
      </p>
      <table className="w-full text-right text-xs tabular-nums">
        <thead>
          <tr>
            <th className="text-left">{t("Date", "তারিখ")}</th>
            <th aria-label={t("Volume", "সংখ্যা")}></th>
            <th>{t("Success", "সফল")}</th>
            <th>{t("Errors", "ত্রুটি")}</th>
          </tr>
        </thead>
        <tbody>
          {store.trend.map((row) => (
            <tr key={row.day}>
              <th scope="row" className="py-1 text-left font-normal">
                {new Date(row.day + "T00:00:00Z").toLocaleDateString(bn ? "bn-BD" : "en-GB", {
                  timeZone: "UTC",
                  day: "numeric",
                  month: "short",
                })}
              </th>
              <td className="w-1/3 px-2">
                <div aria-hidden="true" className="flex h-2 overflow-hidden rounded bg-slate-200">
                  <span className="bg-teal-700" style={{ width: (100 * row.ok) / max + "%" }} />
                  <span className="bg-orange-700" style={{ width: (100 * row.failed) / max + "%" }} />
                </div>
              </td>
              <td>{row.ok}</td>
              <td>{row.failed}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3 className="mt-3 font-medium">{t("Recent errors · last 8", "সাম্প্রতিক ত্রুটি · সর্বশেষ ৮টি")}</h3>
      <p>
        {t(
          "History includes errors that may already be resolved.",
          "সমাধান করা ত্রুটিও এখানে থাকতে পারে।",
        )}
      </p>
      {store.incidents?.length ? (
        <ul>
          {store.incidents.map((row) => (
            <li className="border-b py-2" key={row.id}>
              {syncTaskName(row.kind, bn)} · #{row.id}
              <br />
              <time dateTime={row.at}>
                {new Date(row.at).toLocaleString(bn ? "bn-BD" : "en-GB", { timeZone: "Asia/Dhaka" })} ·{" "}
                {t("Dhaka", "ঢাকা")}
              </time>
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("No errors in the last week.", "গত সপ্তাহে কোনো ত্রুটি নেই।")}</p>
      )}
      <p className="my-2">
        {t(
          "The report includes store ID, counts and incident IDs. It excludes customer details and keys.",
          "রিপোর্টে স্টোর আইডি, সংখ্যা ও ত্রুটির আইডি আছে। গ্রাহকের তথ্য বা কী নেই।",
        )}
      </p>
      <button
        className="rounded-lg border border-indigo-300 px-3 py-2 font-medium text-indigo-800 disabled:opacity-50"
        onClick={download}
        disabled={stale}
      >
        {t("Download diagnostics", "রিপোর্ট ডাউনলোড করুন")}
      </button>
    </details>
  );
}
