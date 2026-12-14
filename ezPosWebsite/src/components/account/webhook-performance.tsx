import { useState, useEffect } from "react";
import { useBn } from "../locale";
import { hookGet } from "@/lib/api/webhooks";
import { primary, input, panel } from "./webhook-styles";
type Stats = {
  total: number;
  delivered: number;
  failed: number;
  retries: number;
  average: number | null;
  p95: number | null;
  availability: number | null;
  delay: number;
  volume: Record<string, number> | null;
  worker: boolean;
  monitor?: {
    incident: string | null;
    threshold: number;
    email: boolean;
    digest: string;
    reconciled: string | null;
    discrepancies: Record<string, number> | null;
  };
};
type Log = { time: string; actor: number; action: string; target: number };
type Props = {
  business: number;
  endpoint: number;
  audit: boolean;
  owner: boolean;
  refresh: number;
  save: (body: unknown) => Promise<void>;
};
export function Performance({ business, endpoint, audit, owner, refresh, save }: Props) {
  const bn = useBn(),
    t = (en: string, bd: string) => (bn ? bd : en);
  const [period, range] = useState("24"),
    [start, from] = useState(""),
    [end, to] = useState(""),
    [report, set] = useState<Stats>(),
    [logs, activity] = useState<Log[]>([]),
    [message, tell] = useState("");
  const root = "/" + endpoint;
  useEffect(() => {
    let stale = false;
    async function load() {
      if (period === "custom" && (!start || !end)) return;
      const a = period === "custom" ? new Date(start) : new Date(Date.now() - Number(period) * 3600000),
        b = period === "custom" ? new Date(end) : new Date();
      const r = await hookGet<Stats[]>(
        business,
        root + "/performance?from=" + a.toISOString() + "&to=" + b.toISOString(),
      );
      if (stale) return;
      set(r.data?.[0]);
      tell(r.ok ? "" : r.message);
      if (audit) {
        const result = await hookGet<Log[]>(business, root + "/activity");
        if (!stale) {
          activity(result.data ?? []);
          if (!result.ok) tell(result.message);
        }
      }
    }
    void load();
    return () => {
      stale = true;
    };
  }, [root, business, audit, period, start, end, refresh]);
  const m = report?.monitor;
  const percent = (v: number, n: number) => (n ? ((100 * v) / n).toFixed(1) + "%" : "—");
  return (
    <section className={panel + " space-y-3"}>
      {message && <p role="alert">{message}</p>}
      {report && !report.worker && (
        <p role="status" className="text-amber-900">
          {t("No recent worker heartbeat. Check the scheduler.", "কর্মী সক্রিয় নেই। শিডিউলার দেখুন।")}
        </p>
      )}
      {m?.incident && <p role="alert">{m.incident}</p>}
      <details>
        <summary className="cursor-pointer font-semibold">
          {t("Live performance & alerts", "লাইভ পরিসংখ্যান ও সতর্কতা")}
        </summary>
        <select
          className={input + " my-3"}
          aria-label="Period"
          value={period}
          onChange={(e) => {
            range(e.target.value);
            set(undefined);
          }}
        >
          {[
            ["1", "1h"],
            ["24", "24h"],
            ["168", "7d"],
            ["720", "30d"],
            ["custom", t("Custom range", "সময় বাছুন")],
          ].map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        {period === "custom" && (
          <>
            <input
              type="datetime-local"
              aria-label="From"
              className={input}
              value={start}
              onChange={(e) => {
                set(undefined);
                from(e.target.value);
              }}
            />
            <input
              type="datetime-local"
              aria-label="Until"
              className={input}
              value={end}
              onChange={(e) => {
                set(undefined);
                to(e.target.value);
              }}
            />
          </>
        )}
        {report && (
          <>
            <dl className="grid grid-cols-2 gap-2">
              {[
                [t("Total", "মোট"), report.total],
                [t("Success", "সাফল্য"), percent(report.delivered, report.delivered + report.failed)],
                [t("Failed", "ব্যর্থ"), report.failed],
                [t("Retried", "পুনঃচেষ্টা"), percent(report.retries, report.total)],
                [
                  t("Mean / P95 (ms)", "গড় / P95 (ms)"),
                  (report.average ?? "—") + " / " + (report.p95 ?? "—"),
                ],
                [
                  t("HTTP availability", "HTTP সাফল্য"),
                  report.availability == null ? "—" : report.availability + "%",
                ],
                [t("Longest overdue", "সর্বোচ্চ বিলম্ব"), report.delay + "s"],
              ].map(([key, value]) => (
                <div key={key} className="rounded-xl bg-slate-50 p-2">
                  <dt className="text-xs">{key}</dt>
                  <dd className="font-medium">{value}</dd>
                </div>
              ))}
            </dl>
            {Object.entries(report.volume ?? {}).map(([k, n]) => (
              <label key={k} className="mt-2 block">
                {k} · {n}
                <progress className="block w-full" value={n} max={report.total} />
              </label>
            ))}
            {m?.reconciled && (
              <p className="my-3">
                {t("Nightly check", "রাতের যাচাই")} · {new Date(m.reconciled).toLocaleString()} ·{" "}
                {Object.entries(m.discrepancies ?? {})
                  .filter(([, v]) => v > 0)
                  .map(([k, v]) => k + " " + v)
                  .join(", ") || t("No issues", "সমস্যা নেই")}
              </p>
            )}
            {owner && (
              <form
                key={[m?.threshold, m?.digest, m?.email].join()}
                className="mt-3 space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void save({
                    email: f.has("email"),
                    threshold: Number(f.get("threshold")),
                    digest: f.get("digest"),
                  });
                }}
              >
                <label className="block">
                  {t("Failure threshold", "ব্যর্থতার সীমা")}
                  <input
                    className={input}
                    name="threshold"
                    type="number"
                    min={2}
                    max={100}
                    required
                    defaultValue={m?.threshold ?? 5}
                  />
                </label>
                <label className="block">
                  {t("Owner summary", "মালিকের প্রতিবেদন")}
                  <select className={input} name="digest" defaultValue={m?.digest ?? "off"}>
                    <option value="off">Off</option>
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                  </select>
                </label>
                <label className="block">
                  <input type="checkbox" name="email" defaultChecked={m?.email} />{" "}
                  {t("Also email verified owners (requires mail service)", "যাচাইকৃত মালিককে ইমেইল করুন")}
                </label>
                <button className={primary}>{t("Save alerts", "সংরক্ষণ")}</button>
              </form>
            )}
          </>
        )}
      </details>
      {audit && (
        <details>
          <summary className="cursor-pointer font-semibold">
            {t("Recent activity", "সাম্প্রতিক কাজ")}
          </summary>
          {logs.map((l, i) => (
            <p key={i}>
              {new Date(l.time).toLocaleString()} · {l.action} #{l.target} · {t("User", "ব্যবহারকারী")} #
              {l.actor}
            </p>
          ))}
        </details>
      )}
    </section>
  );
}
