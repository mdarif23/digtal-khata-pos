import { useEffect, useState } from "react";
import { hookGet, type WebhookEndpoint, type WebhookDelivery as Row } from "@/lib/api/webhooks";
import { useBn } from "../locale";
import { action, input, panel, primary, webhookLabel } from "./webhook-styles";
type Props = {
  business: number;
  endpoint: WebhookEndpoint;
  rows: Row[];
  error: boolean;
  allowed: boolean;
  perform: (path: string, body: unknown) => Promise<void>;
};
type Detail = {
  revision: number;
  site: string;
  resourceVersion: string;
  payload: unknown;
  attempts: {
    started: string;
    id: string;
    attempt: number;
    http: number;
    outcome: string;
    duration: number;
    replay: number;
  }[];
};
export function HookHistory({ business, endpoint, rows, error, allowed, perform }: Props) {
  const bn = useBn(),
    t = (a: string, b: string) => (bn ? b : a);
  const root = "/" + endpoint.id;
  const [query, filter] = useState(""),
    [pages, page] = useState<number[]>([]),
    [list, show] = useState<{ search: string; items: Row[] }>(),
    [message, tell] = useState("");
  const [selected, choose] = useState<Row[]>([]),
    [focus, open] = useState<number>(),
    [detail, inspect] = useState<Detail>();
  const search = query + (pages.length ? "&before=" + pages.at(-1) : "");
  const loading = !!search && list?.search !== search;
  const data = search ? (loading ? [] : (list?.items ?? [])) : rows;
  const active = data.find((x) => x.id === focus);
  useEffect(() => {
    if (!search) return;
    let stale = false;
    void hookGet<Row[]>(business, root + "/deliveries?" + search).then((r) => {
      if (!stale) {
        show({ search, items: r.data ?? [] });
        tell(r.ok ? "" : r.message);
      }
    });
    return () => {
      stale = true;
    };
  }, [business, root, search, rows]);
  useEffect(() => {
    if (!focus) return;
    let stale = false;
    void hookGet<Detail[]>(business, root + "/deliveries/" + focus).then((r) => {
      if (!stale) {
        inspect(r.data?.[0]);
        if (!r.ok) tell(r.message);
      }
    });
    return () => {
      stale = true;
    };
  }, [business, root, focus, rows]);
  const reset = (stack: number[]) => {
    choose([]);
    open(undefined);
    tell("");
    page(stack);
  };
  const guidance = (code: number | null) =>
    (
      ({
        400: t("Check the request format.", "ফরম্যাট দেখুন।"),
        401: t("Check signature and secret.", "স্বাক্ষর ও কী দেখুন।"),
        403: t("Review access rules.", "অনুমতি দেখুন।"),
        404: t("Verify the destination URL.", "ঠিকানা দেখুন।"),
        429: t("Slow down or raise receiver limits.", "গ্রহণের সীমা দেখুন।"),
        500: t("Check application logs.", "লগ দেখুন।"),
        503: t("Receiver unavailable. Check service health.", "সার্ভিস দেখুন।"),
      }) as Record<number, string>
    )[code ?? 0] ??
    t(
      "Check HTTPS, DNS, key and access. Respond within 10 seconds.",
      "HTTPS, DNS ও কী দেখুন। ১০ সেকেন্ডে উত্তর দিন।",
    );
  const recover = async (kind: string, items: Row[]) => {
    if (
      !confirm(
        (kind === "cancel"
          ? t("Cancel pending delivery?", "বাতিল করবেন?")
          : t("Replay to ", "আবার পাঠাবেন ") + endpoint.url + "?") +
          "\n" +
          items.map((x) => "#" + x.id + " " + x.event + " · " + x.eventId).join("\n"),
      )
    )
      return;
    choose([]);
    await perform(root + "/recover", {
      action: kind,
      items: items.map((x) => ({ id: x.id, replay: x.replayCount })),
    });
  };
  return (
    <section className="space-y-3">
      <h3 className="font-semibold">{t("Delivery history", "ডেলিভারি ইতিহাস")}</h3>
      <details>
        <summary className="cursor-pointer text-indigo-700">{t("Filters", "ফিল্টার")}</summary>
        <form
          className="mt-3 grid gap-2 sm:grid-cols-2"
          onReset={() => {
            reset([]);
            filter("");
          }}
          onSubmit={(e) => {
            e.preventDefault();
            const params = new URLSearchParams();
            for (const [k, v] of new FormData(e.currentTarget)) {
              if (!v) continue;
              params.set(
                k,
                k === "from" || k === "to" ? new Date(String(v)).toISOString() : String(v).trim(),
              );
            }
            reset([]);
            filter(params.toString());
          }}
        >
          {[
            ["status", "pending", "failed", "delivered", "cancelled"],
            ["mode", "test", "live"],
            ["event", ...new Set([...endpoint.events, ...rows.map((x) => x.event)])],
          ].map(([k, ...options]) => (
            <select key={k} name={k} aria-label={k} className={input}>
              <option value="">{k}</option>
              {options.map((x) => (
                <option key={x} value={x}>
                  {webhookLabel(x, bn)}
                </option>
              ))}
            </select>
          ))}
          {["orderId", "eventId", "http", "from", "to"].map((k) => (
            <label key={k}>
              {
                (
                  {
                    orderId: t("Order ID", "অর্ডার আইডি"),
                    eventId: t("Event ID", "ইভেন্ট আইডি"),
                    http: t("HTTP status", "HTTP স্ট্যাটাস"),
                    from: t("From", "শুরু"),
                    to: t("Until", "শেষ"),
                  } as Record<string, string>
                )[k]
              }
              <input
                name={k}
                type={["from", "to"].includes(k) ? "datetime-local" : "text"}
                className={input + " w-full"}
              />
            </label>
          ))}
          <button className={primary}>{t("Apply", "প্রয়োগ")}</button>
          <button type="reset" className={action}>
            {t("Clear", "মুছুন")}
          </button>
        </form>
      </details>
      {(error || message) && (
        <p role="alert">{message || t("Refresh to reload history", "রিফ্রেশ করুন")}</p>
      )}
      {!!selected.length && allowed && (
        <button className={primary} onClick={() => void recover("replay", selected)}>
          {t("Review and replay", "যাচাই করে আবার পাঠান")} ({selected.length})
        </button>
      )}
      {!error && loading && <p role="status">{t("Loading deliveries…", "ডেলিভারি লোড হচ্ছে…")}</p>}
      {!error && !message && !loading && !data.length && (
        <p>
          {search
            ? t("No matching deliveries. Try clearing filters.", "কোনো মিল নেই। ফিল্টার মুছে দেখুন।")
            : t("No deliveries here yet", "ডেলিভারি নেই")}
        </p>
      )}
      {!error &&
        data.map((r) => (
          <div key={r.id} className="border-t border-slate-100 py-3">
            <div className="flex flex-wrap items-center gap-2">
              {allowed && r.status === "failed" && !r.redacted && (
                <input
                  aria-label={"Replay #" + r.id}
                  type="checkbox"
                  checked={selected.some((x) => x.id === r.id)}
                  onChange={(e) =>
                    choose(e.target.checked ? [...selected, r] : selected.filter((x) => x.id !== r.id))
                  }
                />
              )}
              <button
                className="text-left text-indigo-800 underline"
                aria-expanded={focus === r.id}
                onClick={() => {
                  inspect(undefined);
                  open(focus === r.id ? undefined : r.id);
                }}
              >
                #{r.id} · {r.event}
              </button>
              <span>
                {r.test ? t("Test", "পরীক্ষা") : t("Live", "লাইভ")} ·{" "}
                {r.sending
                  ? t("Sending", "পাঠানো হচ্ছে")
                  : r.status === "pending" && r.attempts
                    ? t("Retrying", "পুনঃচেষ্টা")
                    : webhookLabel(r.status, bn)}{" "}
                · HTTP {r.responseStatus ?? "—"} · {r.attempts}{" "}
                {t(r.attempts === 1 ? "attempt" : "attempts", "বার")} · {r.duration ?? "—"} ms
              </span>
            </div>
            <p className="text-xs text-slate-600">{new Date(r.createdAt).toLocaleString()}</p>
            {(r.status === "failed" || r.lastError) && (
              <p className="my-2 text-amber-900">
                {r.lastError === "Verification response missing"
                  ? t(
                      "Return X-Ezpos-Confirmation using the signing key. See the developer guide.",
                      "কী ব্যবহার করে X-Ezpos-Confirmation ফেরত দিন। গাইড দেখুন।",
                    )
                  : guidance(r.responseStatus)}
              </p>
            )}
            {allowed && r.status === "pending" && !r.sending && (
              <button className={action} onClick={() => void recover("cancel", [r])}>
                {t("Cancel pending", "বাতিল করুন")}
              </button>
            )}
            {active?.id === r.id && (
              <div className={panel}>
                <p>
                  {r.eventId} · v1 ·{" "}
                  {r.deliveredAt
                    ? new Date(r.deliveredAt).toLocaleString()
                    : r.status === "pending"
                      ? t("Next attempt ", "পরবর্তী চেষ্টা ") + new Date(r.nextAttemptAt).toLocaleString()
                      : ""}
                </p>
                {detail && (
                  <>
                    <p>
                      Site {detail.site ?? "—"} · revision {detail.revision} · resource{" "}
                      {detail.resourceVersion ?? "—"}
                    </p>
                    <pre tabIndex={0} className="my-2 overflow-auto bg-slate-100 p-3">
                      X-Ezpos-Delivery {r.id}
                      {"\n"}X-Ezpos-Event {r.event}
                      {"\n"}
                      {JSON.stringify(detail.payload, null, 2)}
                    </pre>
                    {detail.attempts?.map((a) => (
                      <p key={a.id}>
                        {new Date(a.started).toLocaleString()} · {a.replay}/{a.attempt} ·{" "}
                        {webhookLabel(a.outcome, bn)} · HTTP {a.http ?? "—"} · {a.duration ?? "—"} ms
                      </p>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        ))}
      {!!pages.length && (
        <button className={action} onClick={() => reset(pages.slice(0, -1))}>
          {t("Newer", "নতুন")}
        </button>
      )}
      {data.length === 50 && (
        <button className={action} onClick={() => reset([...pages, data[49].id])}>
          {t("Older", "পুরোনো")}
        </button>
      )}
    </section>
  );
}
