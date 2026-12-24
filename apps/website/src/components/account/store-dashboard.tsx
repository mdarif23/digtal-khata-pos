"use client";
import { useEffect, useState } from "react";
import { useBn } from "../locale";
import { Button } from "@/components/ui/button";
import {
  fetchStorefrontAnalytics,
  publishStorefront,
  unpublishStorefront,
  type StorefrontDetail,
  type StorefrontAnalytics,
  type StoreQueue,
} from "@/lib/api/online-store";
import { ReadinessPanel, launchFixes } from "./store-readiness";
import { useStoreWorkspace } from "./store-shell";
import { StoreActions, posLink } from "./store-actions";

export function ShiftReview({ store }: { store: StorefrontDetail }) {
  const bn = useBn();
  const data = store.operations;
  if (!data) return null;
  const orders = store.access?.orders;
  const issues = [
    [data.money, "Check payment and order totals before taking more orders.", "আরও অর্ডার নেওয়ার আগে পেমেন্ট ও অর্ডারের মোট যাচাই করুন।", "failed"],
    [data.payouts, "Match courier statements against deposits in Finance.", "ফিন্যান্সে জমার সঙ্গে কুরিয়ার বিবরণী মেলান।", "cod"],
    [data.overdue, "Verify expired holds before releasing stock.", "মজুত ছাড়ার আগে মেয়াদোত্তীর্ণ সংরক্ষণ যাচাই করুন।", "confirmation"],
    [data.courier ?? 0, "Check the courier invoice and tracking status before booking again.", "আবার বুক করার আগে কুরিয়ারের চালান ও ট্র্যাকিং যাচাই করুন।", "dispatch"],
    [data.dispatch, "Contact the fulfillment team about overdue dispatches.", "বিলম্বিত চালান নিয়ে ডেলিভারি দলের সঙ্গে যোগাযোগ করুন।", "dispatch"],
    [data.notices, "Check delivery logs before resending customer messages.", "গ্রাহককে আবার বার্তা পাঠানোর আগে ডেলিভারি লগ দেখুন।", "open"],
  ] as const;
  const active = issues.filter(([count]) => count > 0);
  return (
    <details className="rounded-lg border p-3" open={data.money > 0 || !!data.courier || undefined}>
      <summary className="cursor-pointer font-semibold">
        {bn ? "শিফট হস্তান্তর" : "Shift handover"} · {bn ? "পর্যালোচনার বিষয়" : "Areas to review"} {active.length + Number(data.alerts.includes("checkout"))}
      </summary>
      <ul className="mt-2 list-disc space-y-2 pl-5">
        {active.map(([count, en, local, queue]) => (
          <li key={en}>{bn ? local : en} ({count}){" "}
            {orders && <a className="underline" href={posLink(store.businessId, store.id, "/online-orders", queue)}>
              {bn ? "সংশ্লিষ্ট অর্ডার" : "Related orders"}
            </a>}
          </li>
        ))}
        {data.alerts.includes("checkout") && <li>{bn ? "চেকআউট পরীক্ষা করুন এবং সহায়তা নিন।" : "Run a checkout test and contact support about the errors."}</li>}
        <li>{bn ? "প্রতিটি রেজিস্টার সিঙ্ক করুন। নগদ গুনে অমিল লিখে রাখুন।" : "Sync each register, count the cash and record any variance."}</li>
        <li>{bn ? "বাকি ক্যাশ অন ডেলিভারি, ফেরত ও অসম্পূর্ণ কাজের দায়িত্ব পরের শিফটকে বুঝিয়ে দিন।" : "Hand over outstanding COD, returns and unresolved orders to the next shift."}</li>
      </ul>
      <p className="mt-2 text-xs">{bn ? "সহায়তার জন্য স্টোর নম্বর" : "Store reference for support"} #{store.id} · {bn ? "অর্ডার নম্বর ও সময় দিন। পাসওয়ার্ড বা পেমেন্টের গোপন তথ্য দেবেন না।" : "Include order reference and time. Leave out passwords and payment credentials."}</p>
    </details>
  );
}

function Operations({store}:{store:StorefrontDetail}){
 const bn=useBn();
 const {refresh}=useStoreWorkspace();
 const data=store.operations;
 const retry=<button className="underline text-sm" onClick={()=>void refresh()}>{bn?"আবার দেখুন":"Refresh"}</button>;
 if(!data)return <p role="alert">{bn?"পরিচালনার তথ্য পাওয়া যায়নি।":"Operations data unavailable."} {retry}</p>;
 const checks=[
 ["money","Payment or total mismatch","অর্থের অমিল", "Finance"],
 ["overdue","Overdue holds","মেয়াদোত্তীর্ণ সংরক্ষণ","Order desk"],
 ["dispatch","Dispatch over 24 hours","২৪ ঘণ্টার বেশি অপেক্ষমাণ","Fulfillment"],
 ["notices","Notification issues · 7 days","বার্তার সমস্যা · ৭ দিন","Support"],
 ["payouts","Statement exceptions","নিষ্পত্তির অমিল","Finance"]
 ] as const;
 return <section className="min-w-0 space-y-3 rounded-xl border p-4 text-sm">
 <div className="flex justify-between"><h2 className="font-semibold">{bn?"পরিচালনা":"Operations"}</h2>{retry}</div>
 {data.money>0&&<p role="alert" className="rounded-lg bg-red-50 p-3 text-red-900">{bn?"নতুন অর্ডার বন্ধ করে হিসাব যাচাই করুন।":"Pause new orders and check payment exceptions with Finance before resuming."}</p>}
 {data.alerts.includes("checkout")&&<p role="alert">{bn?"চেকআউট যাচাই করুন।":"Check checkout failures with support before taking more orders."}</p>}
 <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{checks.map(([k,en,local,team])=><li key={k} className={data[k]?"rounded-lg bg-amber-50 p-3 text-amber-950":"rounded-lg border p-3"}>{bn?local:en} · <strong>{data[k]}</strong>{data[k]>0&&<span className="block">{bn ? ({ Finance: "হিসাব", "Order desk": "অর্ডার ডেস্ক", Fulfillment: "ডেলিভারি", Support: "সহায়তা" })[team] : team}</span>}</li>)}</ul>
 <ShiftReview store={store} />
 {store.access?.orders && <a href={posLink(store.businessId,store.id,"/online-orders")} className="inline-block underline">{bn?"অর্ডার পর্যালোচনা":"Review online orders"}</a>}
 <details><summary className="cursor-pointer font-medium">{bn?"চেকআউট · বর্তমান ও আগের ২৩ ঘণ্টা":"Checkout · current hour and previous 23 hours"}</summary>
 {!data.methods.length?<p>{bn?"কোনো কার্যক্রম নেই":"No activity recorded"}</p>:<div className="overflow-auto"><table className="w-full whitespace-nowrap text-left">
 <thead><tr>{(bn?["পদ্ধতি","চেষ্টা","গৃহীত","দাম বদল","সার্ভার ত্রুটি","অর্ডার","নিশ্চিত"]:["Method","Attempts","Accepted","Requotes","Server errors","Orders","Confirmed"]).map(v=><th key={v} className="p-2">{v}</th>)}</tr></thead>
 <tbody>{data.methods.map(r=><tr key={r.method}>{[r.method,r.attempts,r.accepted,r.changed,r.errors,r.placed,r.completed].map((v,i)=><td key={i} className="p-2">{v}</td>)}</tr>)}</tbody></table></div>}
 <p>{bn?"চেষ্টায় পুনরায় পাঠানো অন্তর্ভুক্ত। নিশ্চিত মানেই পরিশোধিত নয়।":"Attempts include retries. Orders count distinct sales. Confirmation may precede payment."}</p>
 {store.analyticsEnabled&&<p>{bn?"সেশনসহ অর্ডার · গত ২৪ ঘণ্টা":"Orders with a session · past 24 hours"} {data.orders-data.untracked} / {data.orders}</p>}
 </details></section>
}
function format(bn: boolean, n: number, money = false) {
  return new Intl.NumberFormat(
    bn ? "bn-BD" : "en-BD",
    money
      ? {
          style: "currency",
          currency: "BDT",
          currencyDisplay: "narrowSymbol",
          minimumFractionDigits: 0,
          maximumFractionDigits: 2,
        }
      : { maximumFractionDigits: 2 },
  ).format(n);
}

export function DailyMetrics({ store }: { store: StorefrontDetail }) {
  const bn = useBn();
  const [days, setDays] = useState(1);
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<{
    now: StorefrontAnalytics;
    previous: StorefrontAnalytics;
    time: Date;
  } | null>();
  useEffect(() => {
    let current = true;
    void Promise.all(
      [false, true].map((prior) => fetchStorefrontAnalytics(store.businessId, store.id, days, prior)),
    ).then(([a, b]) => {
      if (current)
        setData(
          a.ok && a.data && b.ok && b.data ? { now: a.data, previous: b.data, time: new Date() } : null,
        );
    });
    return () => {
      current = false;
    };
  }, [days, retry, store.businessId, store.id, store.readiness?.checkedAt]);
  const metrics: [
    string,
    string,
    (a: StorefrontAnalytics) => number | null,
    "cash" | "visits" | "rate" | "count",
  ][] = [
    ["Net sales incl. shipping (excl. VAT)", "ডেলিভারিসহ নিট বিক্রয় (ভ্যাট বাদে)", (a) => a.netSalesIncludingShipping ?? a.revenue + a.shipping, "cash"],
    ["Collections", "আদায়", (a) => a.collected, "cash"],
    ["Orders placed", "নতুন অর্ডার", (a) => a.orders, "count"],
    ["Visitor sessions", "ভিজিটর সেশন", (a) => a.tracked.sessions, "visits"],
    ["Conversion", "রূপান্তর", (a) => a.conversionRate, "rate"],
  ];
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap justify-between items-center gap-2">
        <h2 className="text-lg font-semibold">{bn ? "বিক্রয় ও ভিজিট" : "Sales and traffic"}</h2>
        <select
          aria-label={bn ? "সময়সীমা" : "Period"}
          className="rounded-lg border p-2 text-sm"
          value={days}
          onChange={(e) => {
            setData(undefined);
            setDays(Number(e.target.value));
          }}
        >
          {[1, 7, 30].map((n) => (
            <option key={n} value={n}>
              {n === 1
                ? bn
                  ? "আজ"
                  : "Today"
                : bn
                  ? "গত " + format(true, n) + " দিন"
                  : "Last " + n + " days"}
            </option>
          ))}
        </select>
      </div>
      {data === undefined ? (
        <p role="status">{bn ? "হিসাব চলছে…" : "Loading totals…"}</p>
      ) : data === null ? (
        <p role="alert">
          {bn ? "হিসাব পাওয়া যায়নি।" : "Totals unavailable."}{" "}
          <button
            className="underline"
            onClick={() => {
              setData(undefined);
              setRetry(retry + 1);
            }}
          >
            {bn ? "আবার চেষ্টা" : "Retry"}
          </button>
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {metrics.map(([en, bd, get, kind]) => {
              const disabled = !store.analyticsEnabled && (kind === "visits" || kind === "rate");
              const show = (n: number | null) =>
                disabled
                  ? bn
                    ? "বন্ধ"
                    : "Off"
                  : n === null
                    ? "—"
                    : format(bn, n, kind === "cash") + (kind === "rate" ? "%" : "");
              return (
                <div
                  className={
                    "min-w-0 rounded-xl border border-slate-200 bg-white p-3 " +
                    (kind === "rate" ? "col-span-2 lg:col-span-1" : "")
                  }
                  key={en}
                >
                  <p className="text-xs font-medium text-slate-600">{bn ? bd : en}</p>
                  <p className="my-2 break-words text-lg md:text-xl font-semibold tabular-nums">
                    {show(get(data.now))}
                  </p>
                  <p className="text-xs text-slate-500">
                    {bn ? "আগে" : "Previous"} · {show(get(data.previous))}
                  </p>
                </div>
              );
            })}
          </div>
          <p className="text-xs text-slate-500">
            {data.now.timezone} ·{" "}
            {bn ? "আগের সমান সময়ের সঙ্গে তুলনা" : "Compared with preceding calendar period"} ·{" "}
            {bn ? "হালনাগাদ" : "Updated"} {data.time.toLocaleTimeString(bn ? "bn-BD" : "en-GB")}
          </p>
          {!data.now.orders && (
            <p className="text-sm">
              {bn ? "এই সময়ে কোনো অর্ডার নেই।" : "No orders placed in this period."}
            </p>
          )}
          {!store.analyticsEnabled && (
            <p className="text-sm">{bn ? "ভিজিটর ট্র্যাকিং বন্ধ আছে।" : "Visitor tracking is disabled."}</p>
          )}
        </>
      )}
    </section>
  );
}

export function WorkList({ store }: { store: StorefrontDetail }) {
  const bn = useBn();
  const q = store.queues;
  const rows: [StoreQueue, string, string][] = [
    ["open", "Open orders", "চলমান অর্ডার"],
    ["confirmation", "Pending confirmation", "অনুমোদনের অপেক্ষায়"],
    ["dispatch", "To dispatch", "পাঠাতে হবে"],
    ["pickup", "Store pickup", "দোকান থেকে সংগ্রহ"],
    ["failed", "Failed payments", "ব্যর্থ পেমেন্ট"],
    ["returns", "Returns", "ফেরত"],
    ["cod", "Outstanding COD", "বাকি ক্যাশ অন ডেলিভারি"],
  ];
  const low = store.readiness?.lowStock ?? [];
  return (
    <section className="space-y-3">
      <h2 className="font-semibold text-lg">{bn ? "এখনকার কাজ" : "Current workload"}</h2>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {q &&
          rows.map(([key, en, bd]) => (
            <a
              key={key}
              href={posLink(store.businessId, store.id, "/online-orders", key)}
              className="flex justify-between gap-2 items-center rounded-lg border bg-white p-3 text-sm hover:border-indigo-400"
            >
              <span>{bn ? bd : en} ↗</span>
              <strong className="text-indigo-800">
                {format(bn, q[key])}
                {key === "cod" && q.codDue !== null && " · " + format(bn, q.codDue, true)}
              </strong>
            </a>
          ))}
        {store.access?.catalog && (
          <details className="rounded-lg border bg-white p-3 text-sm">
            <summary className="cursor-pointer">
              {bn ? "কম মজুত" : "Low stock"} (≤ {format(bn, 5)}) · {format(bn, low.length)}
            </summary>
            {low.map((item, i) => (
              <a
                className="block py-2 underline"
                key={i}
                href={"/account/online-store/" + store.id + "/products#product-" + item.id}
              >
                {item.name} · {format(bn, item.stock)}
              </a>
            ))}
          </details>
        )}
      </div>
    </section>
  );
}

export function StoreDashboard() {
  const bn = useBn();
  const { store, refresh } = useStoreWorkspace();
  const access = store.access!;
  const live = store.status === "published";
  const suspended = store.status === "suspended";
  const h = store.readiness;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [steps, setSteps] = useState<string[]>([]);
  const key = "ezpos-launch-" + store.businessId + "-" + store.id + "-" + store.updatedAt;
  useEffect(() => {
    try {
      const progress = localStorage.getItem(key);
      queueMicrotask(() => setSteps(progress ? progress.split(",") : []));
    } catch {}
  }, [key]);
  function complete(step: string) {
    const next = Array.from(new Set([...steps, step]));
    try {
      localStorage.setItem(key, next.join(","));
    } catch {}
    setSteps(next);
  }
  async function publish(pause = false) {
    setBusy(true);
    try {
    const result = pause?await unpublishStorefront(store.businessId,store.id):await publishStorefront(store.businessId,store.id,store.designRevision);
    setMessage(
      result.ok
        ? bn
          ? "স্টোর হালনাগাদ হয়েছে।"
          : "Store updated."
        : bn
          ? "প্রকাশের অবস্থা বদলানো যায়নি। প্রস্তুতি যাচাই করুন।"
          : result.message,
    );
    await refresh();
    } catch {
      setMessage(bn ? "সংযোগ বিচ্ছিন্ন। আবার চেষ্টা করার আগে স্টোরের অবস্থা যাচাই করুন।" : "Connection interrupted. Refresh the store status before retrying.");
    } finally {
      setBusy(false);
    }
  }
  const required = h?.checks.filter((c) => c.status !== "warning") ?? [];
  const blocker = required.find(check => check.status === "blocker");
  const optional = [
    steps.includes("preview"),
    steps.includes("test"),
    ...(access.domains
      ? [store.domains.some((d) => d.kind === "custom" && d.status === "verified")]
      : []),
  ];
  return (
    <div className="space-y-6">
      <div className="flex items-center flex-wrap justify-between gap-3">
        <StoreActions
          business={store.businessId}
          store={store}
          access={access}
          onPreview={() => complete("preview")}
        />
        <button className="text-sm underline" onClick={() => void refresh()}>
          {bn ? "হালনাগাদ" : "Refresh"} ↻
        </button>
      </div>
      {!!store.differences?.length&&<p className="text-sm text-amber-800">{bn?"প্রকাশের অপেক্ষায়":"Pending publication"} · {store.differences.join(", ")}</p>}
      {message && <p role="status">{message}</p>}
      {suspended && (
        <p role="alert" className="rounded-xl bg-amber-50 p-4">
          {bn
            ? "স্টোর স্থগিত। সহায়তা টিমের সাথে যোগাযোগ করুন।"
            : "Store suspended. Contact support to restore access."}
        </p>
      )}
      {store.operations!==undefined&&<Operations store={store} />}
      {live && access.reports && <DailyMetrics store={store} />}
      {(live || store.publishedVersionId != null) && (access.orders || access.catalog) && (
        <WorkList store={store} />
      )}
      {!live && !suspended && access.manage && (
        <section className="rounded-xl bg-slate-900 p-5 text-white space-y-3">
          <h2 className="text-lg font-semibold">{bn ? "স্টোর চালু করুন" : "Launch your store"}</h2>
          <p className="text-sm">
            {bn
              ? "নাম ও থিম → পণ্য → ডেলিভারি বা সংগ্রহ → পেমেন্ট → প্রকাশ"
              : "Name and theme → Products → Delivery or pickup → Payments → Publish"}
          </p>
          <p>
            {bn ? "আবশ্যক" : "Required"} ·{" "}
            {format(bn, required.filter((c) => c.status === "pass").length)} /{" "}
            {format(bn, required.length)}
          </p>
          {blocker && <a className="block underline underline-offset-4" href={blocker.href}>
            {bn ? "প্রথমে এই সমস্যা ঠিক করুন" : "Next step"} · {bn ? (launchFixes[blocker.key] ?? blocker.message) : blocker.message} →
          </a>}
          <progress
            aria-label={bn ? "প্রস্তুতি" : "Launch progress"}
            className="w-full accent-emerald-400"
            value={required.filter((c) => c.status === "pass").length}
            max={required.length || 1}
          />
          <p className="text-sm">
            {bn ? "ঐচ্ছিক" : "Optional"} · {format(bn, optional.filter(Boolean).length)} /{" "}
            {format(bn, optional.length)}
          </p>
          <ul className="flex flex-wrap gap-4 text-sm">
            {[
              bn ? "প্রিভিউ" : "Preview",
              bn ? "পরীক্ষামূলক অর্ডার" : "Test checkout",
              bn ? "নিজস্ব ডোমেইন" : "Custom domain",
            ]
              .slice(0, optional.length)
              .map((label, i) => (
                <li key={i}>
                  {optional[i] ? "✓" : "○"} {label}
                </li>
              ))}
          </ul>
          <p className="text-xs text-slate-300">
            {bn
              ? "প্রিভিউ ও পরীক্ষার অগ্রগতি এই ব্রাউজারে থাকে।"
              : "Preview and test progress is saved in this browser."}
          </p>
        </section>
      )}
      <ReadinessPanel
        store={store}
        compact={!access.manage || suspended}
        onRefresh={refresh}
        onTest={() => complete("test")}
      />
      {access.manage && !suspended && (
        <div className="flex flex-wrap gap-3">
          {(!live || store.changed) && (
            <Button disabled={busy || !h?.ready} onClick={() => void publish()}>
              {live ? (bn ? "পরিবর্তন প্রকাশ" : "Publish changes") : bn ? "স্টোর প্রকাশ" : "Publish store"}
            </Button>
          )}
          {live && (
            <Button variant="outline" disabled={busy} onClick={() => void publish(true)}>
              {bn ? "প্রকাশ বন্ধ" : "Unpublish"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
