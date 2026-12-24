"use client";
import {useStoreWorkspace} from "./store-shell";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { formatPrice } from "@/lib/format";
import {
  fetchStorefront,
  fetchStorefrontAnalytics,
  updateStorefront,
  type StorefrontAnalytics,
} from "@/lib/api/online-store";

/**
 * Storefront analytics: TRACKED metrics from the beacon + measured orders/
 * revenue from the unified sales table. Nothing here is estimated — when a
 * number is unavailable it shows as 0/— with an explanation.
 */
export function StoreAnalytics() {
  const bn = useBn();
  const {store}=useStoreWorkspace();
  const params = useParams<{ id: string }>();
  const storeId = Number(params?.id);
  const { businessId } = useActiveBusiness();
  const [analytics, setAnalytics] = useState<StorefrontAnalytics | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [days, setDays] = useState(30);

  const request = useRef(0);
  const load = useCallback(async () => {
    if (!businessId || !Number.isInteger(storeId) || storeId <= 0) return;
    const version = ++request.current;
    setAnalytics(null);
    setMessage(null);
    const [analyticsResult, detailResult] = await Promise.all([
      fetchStorefrontAnalytics(businessId, storeId, days),
      fetchStorefront(businessId, storeId),
    ]);
    if (request.current !== version) return;
    if (analyticsResult.ok && analyticsResult.data) {
      setAnalytics(analyticsResult.data);
    } else {
      setMessage(analyticsResult.message);
    }
    if (detailResult.ok && detailResult.data) {
      setEnabled(detailResult.data.analyticsEnabled === true);
    }
  }, [businessId, storeId, days]);

  useEffect(() => {
    const cancel = scheduleLoad(() => load());
    return () => {
      // Invalidate in-flight responses as well as canceling a scheduled load.
      request.current += 1;
      cancel();
    };
  }, [load]);

  async function toggleTracking() {
    if (!businessId || enabled === null) return;
    const result = await updateStorefront(businessId, storeId, {
      analyticsEnabled: !enabled,
    });
    if (result.ok) {
      setEnabled(!enabled);
      await load();
    } else {
      setMessage(result.message);
    }
  }

  return (
    <div className="space-y-6">
      {message ? <Alert tone="warning" title={message} role="alert" /> : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-slate-900">
          {bn ? "স্টোরের পরিসংখ্যান" : "Store analytics"}
        </h2>
        <div className="flex items-center gap-2 text-sm">
          {enabled === false && store.access?.tracking ? (
            <Button size="sm" onClick={() => void toggleTracking()}>
              {bn ? "ট্র্যাকিং চালু করুন" : "Enable tracking"}
            </Button>
          ) : enabled === true && store.access?.manage ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void toggleTracking()}
            >
              {bn ? "ট্র্যাকিং বন্ধ রাখুন" : "Pause tracking"}
            </Button>
          ) : null}
          <select
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
            aria-label={bn ? "সময়কাল" : "Period"}
            className="rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
          >
            <option value={7}>{bn ? "শেষ ৭ দিন" : "Last 7 days"}</option>
            <option value={30}>{bn ? "শেষ ৩০ দিন" : "Last 30 days"}</option>
            <option value={90}>{bn ? "শেষ ৯০ দিন" : "Last 90 days"}</option>
          </select>
        </div>
      </div>

      {enabled === false ? (
        <Alert
          tone="info"
          title={
            bn
              ? "ট্র্যাকিং বন্ধ আছে। ভিজিট ও পণ্য দেখার তথ্য পেতে চালু করুন। অর্ডার ও আয় সব সময় গণনা করা হয়।"
              : "Tracking is paused. Enable it to collect visits and product views — orders and revenue are always counted."
          }
        />
      ) : null}

      {analytics === null ? (
        <p className="text-sm text-slate-500" role="status">
          {!message && (bn ? "পরিসংখ্যান লোড হচ্ছে…" : "Loading analytics…")}
        </p>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Metric
              label={bn ? "ট্র্যাক করা সেশন" : "Tracked sessions"}
              value={String(analytics.tracked.sessions)}
              tracked
            />
            <Metric
              label={bn ? "পণ্য দেখা হয়েছে" : "Product views"}
              value={String(analytics.tracked.productViews)}
              tracked
            />
            <Metric
              label={bn ? "অনলাইন অর্ডার" : "Online orders"}
              value={String(analytics.orders)}
              tracked
            />
            <Metric
              label={bn ? "অর্ডারে রূপান্তরের হার" : "Conversion rate"}
              value={
                analytics.conversionRate === null
                  ? "—"
                  : `${analytics.conversionRate}%`
              }
              tracked
            />
          </div>
          <p className="text-sm text-slate-600">{analytics.from} – {analytics.to} · {analytics.timezone}</p>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {([
              ["অর্ডারের মোট মূল্য", "Placed order value", analytics.placedValue],
              ["অপেক্ষমাণ অর্ডারের মূল্য", "Pending order value", analytics.pendingValue],
              ["নিশ্চিত অর্ডারের মূল্য", "Confirmed order value", analytics.confirmedValue],
              ["মোট পণ্য বিক্রয়", "Gross merchandise", analytics.grossMerchandise],
              ["ছাড়", "Discounts", analytics.discounts],
              ["ভ্যাট বাদে ফেরত", "Refunds excluding VAT", analytics.refunds],
              ["ফেরতের পরে ডেলিভারিসহ নিট বিক্রয় (ভ্যাট বাদে)", "Net sales including shipping after refunds (excl. VAT)",
                analytics.netSalesIncludingShipping ?? analytics.revenue + analytics.shipping],
              ["ডেলিভারি ফি", "Shipping charged", analytics.shipping],
              ["আদায়", "Payments collected", analytics.collected],
              ["ডেলিভারির পর বাকি", "Outstanding after delivery", analytics.deliveredDue],
              ["নিশ্চিত অর্ডারে বাকি", "Outstanding on confirmed orders", analytics.outstanding],
            ] as const).map(([bangla, english, amount]) =>
              <Metric key={english} label={bn ? bangla : english} value={formatPrice(amount, "BDT")} tracked />)}
          </div>
          <p className="text-sm text-slate-600">
            {bn
              ? "নিট বিক্রয়ে ডেলিভারি ফি অন্তর্ভুক্ত এবং প্রতিটি ফেরত একবারই বাদ দেওয়া হয়। ডেলিভারি ফিতে মূল চার্জ দেখানো হয়। ফেরত যে তারিখে নথিভুক্ত করা হয় সেই তারিখে হিসাব করা হয়।"
              : "Net sales include shipping and deduct each refund once. Shipping charged shows the original fee. Refunds count on the date they are recorded."}
          </p>
          <p className="text-sm text-slate-600">
            {bn ? "নিশ্চিত" : "Confirmed"} {analytics.confirmedOrders} · {bn ? "অপেক্ষমাণ" : "Pending"} {analytics.pendingOrders}
          </p>
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <h3 className="mb-3 font-semibold">{bn ? "ক্রেতার কার্যক্রম" : "Shopping activity"}</h3>
            <dl className="grid gap-3 sm:grid-cols-2">
              {([
                ["ভিজিট", "Visits", analytics.tracked.visits],
                ["কার্টে যোগ", "Add-to-cart events", analytics.tracked.addToCarts],
                ["চেকআউট শুরু", "Checkout starts", analytics.tracked.checkoutStarts],
                ["অর্ডার করা সেশন", "Converted sessions", analytics.tracked.convertedSessions],
                ["সেশনের সাথে মেলা অর্ডার", "Orders matched to visits", analytics.tracked.orders + " / " + analytics.orders],
                ["পরিশোধের হার", "Paid conversion", analytics.paidConversionRate === null ? "—" : analytics.paidConversionRate + "%"],
                ["ডেলিভারির হার", "Delivered or picked up", analytics.deliveredConversionRate === null ? "—" : analytics.deliveredConversionRate + "%"],
              ] as const).map(([bangla, english, value]) =>
                <div key={english} className="flex justify-between gap-2 text-sm">
                  <dt>{bn ? bangla : english}</dt><dd className="font-semibold">{value}</dd>
                </div>)}
            </dl>
          </section>
          {!!analytics.campaigns?.length&&<section className="min-w-0 space-y-3 rounded-xl border p-4">
<h3 className="font-semibold">{bn?"প্রচারণার ফলাফল":"Campaign contribution"}</h3>
<p className="text-sm">Orders placed in this period, grouped by checkout tag and source. Current status, gross receipts and refunds through the period end. Untagged orders are unattributed. Repeat buyers are distinct signed-in shoppers per row.</p>
<div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm"><thead><tr>{["Campaign","Source","Orders","Repeat buyers","Paid referrals","Cancelled","Confirmed","Collected","Refunded"].map(label=><th className="p-2" key={label}>{label}</th>)}</tr></thead><tbody>{analytics.campaigns.map(r=><tr key={r.source+"-"+r.campaign} className="border-t">{[r.campaign,r.source,r.orders,r.repeat_buyers,r.referrals,r.cancellations,formatPrice(r.confirmed,"BDT"),formatPrice(r.collected,"BDT"),formatPrice(r.refunds,"BDT")].map((v,i)=><td key={i} className="p-2">{v}</td>)}</tr>)}</tbody></table></div></section>}
          {analytics.bestSellers.length > 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <h3 className="font-semibold text-slate-900">
                {bn ? "সবচেয়ে বেশি বিক্রি" : "Best sellers"}
              </h3>
              <ul className="mt-3 space-y-1 text-sm">
                {analytics.bestSellers.map((product, index) => (
                  <li
                    key={product.productId}
                    className="flex justify-between gap-2"
                  >
                    <span>
                      {index + 1}. {product.name}
                    </span>
                    <span className="text-slate-500">
                      {product.quantity} {bn ? "টি বিক্রি" : "sold"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <ul className="space-y-1 text-xs text-slate-500">
            {(bn ? ["অর্ডারের তারিখ স্থানীয় সময় অনুযায়ী। বাতিল অর্ডার বাদ দেওয়া হয়েছে।", "নিট বিক্রয়ে ভ্যাট ও ডেলিভারি ফি নেই। আদায় ও ফেরত নিজ নিজ তারিখে দেখানো হয়।", "একই সময়ে ভিজিট ও অর্ডার করা সেশনের হার দেখানো হয়।"] : analytics.notes).map((note) => (
              <li key={note}>· {note}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  tracked,
}: {
  label: string;
  value: string;
  tracked: boolean;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
        {label} {!tracked ? "(not tracked)" : ""}
      </p>
      <p className="mt-1 text-xl font-bold text-slate-900">{value}</p>
    </div>
  );
}
