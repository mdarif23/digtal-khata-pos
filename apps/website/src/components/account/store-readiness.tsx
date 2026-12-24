"use client";
import { useState } from "react";
import { testCheckout, type StorefrontDetail, type StoreReadiness } from "@/lib/api/online-store";
import { useBn } from "../locale";

const labels: Record<string, [string, string]> = {
  host: ["Hosted URL", "হোস্টেড লিংক"],
  design: ["Saved design", "সংরক্ষিত ডিজাইন"],
  branch: ["Selling location", "বিক্রয় শাখা"],
  products: ["In-stock products", "মজুত পণ্য"],
  payment: ["Payment methods", "পেমেন্ট পদ্ধতি"],
  fulfillment: ["Delivery or pickup", "ডেলিভারি বা সংগ্রহ"],
  combination: ["Available checkout", "চেকআউট সুবিধা"],
  gateway: ["Gateway", "অনলাইন পেমেন্ট"],
  legacy: ["Default payment", "ডিফল্ট পেমেন্ট"],
  pickup: ["Pickup", "দোকান থেকে সংগ্রহ"],
  attention: ["Product issues", "পণ্যের সমস্যা"],
};
export const launchFixes: Record<string, string> = {
  host: "হোস্টেড লিংক ও সার্টিফিকেট যাচাই করুন",
  design: "সঠিক থিম ও ডিজাইন সংরক্ষণ করুন",
  branch: "অনলাইন বিক্রয় ও ডিফল্ট শাখা সক্রিয় করুন",
  products: "সঠিক মূল্য ও মজুতসহ অন্তত একটি পণ্য প্রকাশ করুন",
  payment: "কার্যকর পেমেন্ট পদ্ধতি চালু করুন",
  fulfillment: "ডেলিভারি এলাকা ও পেমেন্ট নির্ধারণ করুন অথবা দোকান থেকে সংগ্রহ ও নগদ চালু করুন",
  combination: "মজুত পণ্যের জন্য ডেলিভারি অথবা সংগ্রহের ব্যবস্থা করুন",
  gateway: "অনলাইন পেমেন্ট বন্ধ আছে। সেবা যাচাই করুন অথবা নগদ পেমেন্ট চালু করুন",
  legacy: "ক্যাশ অন ডেলিভারি পছন্দ নিশ্চিত করুন",
  pickup: "শাখা ও সংগ্রহের সময় নগদ পেমেন্টের অনুমতি যাচাই করুন",
  attention: "অনুপলব্ধ পণ্য পর্যালোচনা করুন",
};
const reasons: Record<string, string> = {
  "Sold out": "স্টক শেষ",
  "Checkout unavailable": "চেকআউট বন্ধ",
  "Activate product and variant": "পণ্য ও ভ্যারিয়েন্ট সক্রিয় করুন",
  "Set a positive selling price": "বিক্রয়মূল্য নির্ধারণ করুন",
  "Assembly requires delivery": "এই পণ্যের জন্য ডেলিভারি প্রয়োজন",
  "Activate the default location": "ডিফল্ট শাখা সক্রিয় করুন",
  "Check assembly components": "উপাদান যাচাই করুন",
  "Serial tracking requires in-store sale": "সিরিয়ালযুক্ত পণ্য দোকানে বিক্রি করুন",
};
export function ReadinessPanel({
  store,
  compact,
  onRefresh,
  onTest,
}: {
  store: StorefrontDetail;
  compact?: boolean;
  onTest?: () => void;
  onRefresh?: () => Promise<void>;
}) {
  const bn = useBn();
  const h = store.readiness;
  if (!h)
    return (
      <p role="alert">{bn ? "প্রকাশের প্রস্তুতি যাচাই করা যায়নি" : "Readiness could not be verified."}</p>
    );
  return (
    <section className="min-w-0 break-words space-y-3 rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">
          {bn ? "প্রকাশের প্রস্তুতি" : "Launch readiness"} ·{" "}
          {h.ready ? (bn ? "প্রস্তুত" : "Ready") : bn ? "সংশোধন প্রয়োজন" : "Action needed"}
        </h2>
        {onRefresh && (
          <button className="underline" onClick={() => void onRefresh()}>
            {bn ? "আবার যাচাই" : "Recheck"}
          </button>
        )}
      </div>
      <p>
        {h.published} {bn ? "প্রকাশিত" : "published"} · {h.purchasable} {bn ? "কেনা যাবে" : "purchasable"}{" "}
        · {h.soldOut} {bn ? "স্টক শেষ" : "sold out"}
      </p>
      {store.status === "published" && !h.ready && (
        <p role="alert" className="text-amber-800">
          {bn
            ? "স্টোর চালু আছে। নিচের সমস্যাগুলো দেখুন।"
            : "Your site remains live. Review the affected purchase options below."}
        </p>
      )}
      <ul className="divide-y divide-slate-100">
        {h.checks
          .filter((c) => !compact || c.status !== "pass")
          .map((c) => (
            <li key={c.key} className="flex flex-wrap justify-between gap-1 py-2">
              <span>
                {labels[c.key]?.[bn ? 1 : 0]} ·{" "}
                {c.status === "pass"
                  ? bn
                    ? "সঠিক"
                    : "Passed"
                  : c.status === "blocker"
                    ? bn
                      ? "বাধা"
                      : "Blocked"
                    : bn
                      ? "সতর্কতা"
                      : "Warning"}
              </span>
              {c.status !== "pass" && (
                <a href={c.href} className="text-amber-800 underline">
                  {bn ? (launchFixes[c.key] ?? c.message) : c.message} →
                </a>
              )}
            </li>
          ))}
      </ul>
      {!!h.issues.length && (
        <details>
          <summary>
            {bn ? "পণ্য পর্যালোচনা" : "Review products"} ({h.issues.length})
          </summary>
          {h.issues.map((i) => (
            <a key={i.id} href={i.href} className="block py-1 underline">
              {i.name} · {bn ? (reasons[i.reason] ?? i.reason) : i.reason}
            </a>
          ))}
        </details>
      )}
      <p className="text-xs text-slate-500">
        {bn ? "নিজস্ব ডোমেইন ঐচ্ছিক। সর্বশেষ যাচাই" : "Custom domains are optional. Last checked"}{" "}
        {new Date(h.checkedAt).toLocaleString(bn ? "bn-BD" : "en-GB")}
      </p>
      {!compact && h.sample && <Simulation onTest={onTest} key={h.checkedAt} health={h} store={store} />}
    </section>
  );
}
function Simulation({
  health: h,
  store,
  onTest,
}: {
  onTest?: () => void;
  health: StoreReadiness;
  store: StorefrontDetail;
}) {
  const bn = useBn();
  const item = h.sample!;
  const [mode, setMode] = useState(item.delivery && h.methods.length ? h.methods[0].method : "pickup");
  const [zoneId, setZone] = useState(h.zones[0]?.id);
  const [area, setArea] = useState(h.zones[0]?.areas[0] ?? "");
  const [quantity, setQuantity] = useState(1);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const pickup = mode === "pickup";
  async function run() {
    if (busy) return;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      setStatus(bn ? "১ থেকে ৯৯ এর মধ্যে পূর্ণসংখ্যা দিন।" : "Enter a whole quantity from 1 to 99.");
      return;
    }
    setStatus("");
    setBusy(true);
    try {
    const result = await testCheckout(store.businessId, store.id, {
      lines: [{ variantId: item.id, quantity }],
      storePickup: pickup,
      paymentMethod: pickup ? "cod" : mode,
      ...(!pickup && { deliveryZoneId: zoneId }),
      city: area,
      area,
    });
    const q = result.data;
    const money = (amount: number) =>
      amount.toLocaleString(bn ? "bn-BD" : "en-BD", { maximumFractionDigits: 2 });
    if (result.ok && q?.test) onTest?.();
    setStatus(
      result.ok && q?.test
        ? (bn ? "পরীক্ষা সফল" : "Test passed") +
            " · ৳" +
            money(q.subtotal) +
            " + ৳" +
            money(q.deliveryFee) +
            " = ৳" +
            money(q.total)
        : bn
          ? "পরীক্ষা ব্যর্থ। পণ্য, মজুত ও ডেলিভারি যাচাই করুন।"
          : result.message,
    );
    } catch {
      setStatus(bn ? "পরীক্ষা করা যায়নি। সংযোগ যাচাই করে আবার চেষ্টা করুন।" : "Test unavailable. Check your connection and retry.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rounded-lg bg-slate-50 p-4">
      <summary className="cursor-pointer font-semibold">
        {bn ? "পরীক্ষামূলক চেকআউট" : "Test checkout"}
      </summary>
      <p className="my-2">
        {bn
          ? "কোনো অর্ডার, পেমেন্ট, স্টক পরিবর্তন বা ডেলিভারি হবে না।"
          : "Simulation only. No order, payment, inventory change or dispatch."}
      </p>
      <fieldset
        disabled={busy}
        className="flex min-w-0 flex-wrap items-center gap-3 [&>*]:max-w-full"
        onChange={() => setStatus("")}
      >
        <label>
          {item.name} ×{" "}
          <input
            type="number"
            min={1}
            max={99}
            className="w-16 rounded border p-2"
            value={quantity}
            onChange={(e) => setQuantity(Number(e.target.value))}
          />
        </label>
        <select
          aria-label={bn ? "পেমেন্ট" : "Payment"}
          className="rounded border p-2"
          value={mode}
          onChange={(e) => setMode(e.target.value)}
        >
          {item.delivery &&
            h.methods.map((m) => (
              <option key={m.method} value={m.method}>
                {m.label ||
                  (m.method === "cod" ? (bn ? "ক্যাশ অন ডেলিভারি" : "Cash on delivery") : "SSLCommerz")}
              </option>
            ))}
          {item.pickup && <option value="pickup">{bn ? "সংগ্রহের সময় নগদ" : "Cash at pickup"}</option>}
        </select>
        {!pickup && (
          <>
            <select
              aria-label={bn ? "ডেলিভারি এলাকা" : "Delivery zone"}
              className="rounded border p-2"
              value={zoneId}
              onChange={(e) => {
                const id = Number(e.target.value);
                setZone(id);
                setArea(h.zones.find((z) => z.id === id)?.areas[0] ?? "");
              }}
            >
              {h.zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </select>
            <input
              aria-label={bn ? "শহর বা এলাকা" : "City or area"}
              className="rounded border p-2"
              value={area}
              onChange={(e) => setArea(e.target.value)}
            />
          </>
        )}
        <button type="button" aria-busy={busy} className="rounded bg-slate-900 px-4 py-2 text-white" onClick={() => void run()}>
          {busy ? (bn ? "যাচাই হচ্ছে…" : "Testing…") : bn ? "পরীক্ষা করুন" : "Run test"}
        </button>
      </fieldset>
      <p role="status" className="mt-2">
        {status}
      </p>
    </details>
  );
}
