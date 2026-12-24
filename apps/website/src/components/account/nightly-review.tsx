"use client";
import type { Integration } from "@/lib/api/integrations";
import { useBn } from "../locale";

const copy: Record<string, [string, string]> = {
  passed: ["Passed", "সফল"],
  review: ["Needs review", "যাচাই প্রয়োজন"],
  queued: ["Waiting", "অপেক্ষায়"],
  running: ["Checking", "যাচাই চলছে"],
  failed: ["Check failed", "যাচাই ব্যর্থ"],
  retrying: ["Retry scheduled", "আবার চেষ্টা করা হবে"],
  cancelled: ["Cancelled", "বাতিল"],
  capture_review: ["Captured payment needs review · order", "আদায় যাচাই করুন · অর্ডার"],
  gateway_amount: ["Gateway amount or currency differs · order", "পেমেন্টের পরিমাণ বা মুদ্রা ভিন্ন · অর্ডার"],
  gateway_reference: ["Bank or order reference differs · order", "ব্যাংক বা অর্ডার রেফারেন্স ভিন্ন · অর্ডার"],
  gateway_risk: ["Check payment risk · order", "পেমেন্ট ঝুঁকি যাচাই করুন · অর্ডার"],
  gateway_settlement: ["Check payment statement · order", "পেমেন্টের বিবরণী যাচাই করুন · অর্ডার"],
  refund_settlement: ["Check refund statement · order", "ফেরতের বিবরণী যাচাই করুন · অর্ডার"],
  gateway_status: ["Payment status differs · order", "পেমেন্টের অবস্থা ভিন্ন · অর্ডার"],
  provider_changed: ["Payment provider changed · order", "পেমেন্ট সেবা বদলেছে · অর্ডার"],
  provider_unavailable: ["Provider could not confirm · order", "পেমেন্ট সেবা নিশ্চিত করেনি · অর্ডার"],
  gateway_capture: ["Gateway reference differs · order", "পেমেন্ট রেফারেন্স ভিন্ন · অর্ডার"],
  missing_or_expired_hold: [
    "Stock hold missing or expired · order",
    "মজুত সংরক্ষণের সময় শেষ বা সংরক্ষণ নেই · অর্ডার",
  ],
  excess_refund: ["Refund exceeds invoice · order", "ইনভয়েসের চেয়ে বেশি ফেরত · অর্ডার"],
  missing_woo_link: ["Missing WooCommerce link · order", "WooCommerce লিংক নেই · অর্ডার"],
  incomplete_publication: ["Incomplete listing · product", "তালিকা অসম্পূর্ণ · পণ্য"],
  unresolved_order: ["Import needs review · WooCommerce order", "আমদানি যাচাই করুন · WooCommerce অর্ডার"],
  exchange_overdue: ["Exchange waiting over 24 hours · order", "বিনিময় ২৪ ঘণ্টার বেশি অপেক্ষায় · অর্ডার"],
  dead_job: ["Retries exhausted · sync job", "সব চেষ্টা ব্যর্থ · সিঙ্ক কাজ"],
  failed_notification: ["Webhook failed · delivery", "ওয়েবহুক ব্যর্থ · ডেলিভারি"],
  split_total: ["Shipment totals differ · order", "চালানের মোট ভিন্ন · অর্ডার"],
  remote_order_unlinked: ["Unlinked WooCommerce order", "সংযোগ নেই · WooCommerce অর্ডার"],
  order_amount: ["Total or currency differs · order", "মোট বা মুদ্রা ভিন্ন · অর্ডার"],
  order_items: ["Items or quantities differ · order", "পণ্য বা পরিমাণ ভিন্ন · অর্ডার"],
  order_status: ["Order status differs · order", "অবস্থা ভিন্ন · অর্ডার"],
  remote_order_missing: ["Missing from WooCommerce · order", "WooCommerce-এ নেই · অর্ডার"],
  duplicate_mapping: ["Duplicate link · variant", "একাধিক লিংক · ভ্যারিয়েন্ট"],
  sku: ["SKU differs · variant", "SKU ভিন্ন · ভ্যারিয়েন্ট"],
  price: ["Price differs · variant", "দাম ভিন্ন · ভ্যারিয়েন্ট"],
  stock: ["Stock differs · variant", "মজুত ভিন্ন · ভ্যারিয়েন্ট"],
  listing_missing: ["Listing missing · variant", "তালিকায় নেই · ভ্যারিয়েন্ট"],
};
export function NightlyReview({ run }: { run: NonNullable<Integration["nightly"]> }) {
  const bn = useBn();
  const label = (key: string) => copy[key]?.[bn ? 1 : 0] ?? key.replaceAll("_", " ");
  const s = run.summary;
  return (
    <details className="rounded-lg border bg-slate-50 p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        {bn ? "রাতের যাচাই" : "Nightly check"} · {run.day} ·{" "}
        {run.currentCycle === false ? (bn ? "আগের যাচাই" : "Previous check") : label(run.status)}
        {run.status === "review" ? " (" + s.issues + ")" : ""}
      </summary>
      {run.currentCycle === false && (
        <p className="mt-2 font-medium text-amber-900">
          {bn
            ? "বর্তমান সংযোগের জন্য এই চক্রের ফল এখনও আসেনি। সিঙ্কের তালিকা দেখুন। আগের ফল"
            : "No result for this connection in the current cycle. Check the sync queue. Previous result"}{" "}
          · {label(run.status)}
        </p>
      )}
      <p className="mt-2">
        {run.status === "failed"
          ? bn
            ? "সংযোগ ও সিঙ্কের ইতিহাস দেখুন। যাচাই শেষ হয়নি।"
            : "Check the connection and sync activity. The scan did not finish."
          : bn
            ? "বাংলাদেশ সময় রাত ২টার পর চলে। সংশোধনের আগে মূল রেকর্ড মিলিয়ে দেখুন।"
            : "Runs after 2 am Bangladesh time. Compare the IDs shown with the original records before making corrections."}
      </p>
      {s.remoteOrders !== undefined && (
        <p className="mt-1">
          {bn ? "WooCommerce অর্ডার" : "WooCommerce orders"} · {s.remoteOrders} /{" "}
          {bn ? "মেলানো ভ্যারিয়েন্ট" : "Linked variants checked"} · {s.checkedVariants ?? 0} /{" "}
          {bn ? "পেমেন্ট যাচাই" : "Gateway checks"} · {s.gatewayChecks ?? 0}
        </p>
      )}
      <ul className="mt-2 space-y-2">
        {Object.entries(s.counts ?? {}).map(([key, n]) => {
          const sample = s.examples
            ?.filter((row) => row.problem === key)
            .slice(0, 5)
            .map((row) => "#" + row.id)
            .join(", ");
          return (
            <li key={key} className="border-t pt-2">
              <strong>{n}</strong> · {label(key)}
              {["refund_settlement", "gateway_settlement"].includes(key) && (
                <p>
                  {bn
                    ? "ফাইন্যান্সে মূল বিবরণী খুলুন। অর্ডার, রেফারেন্স ও ফি কাটার আগের পরিমাণ মেলান। যাচাই না হওয়া পর্যন্ত অনুমোদন দেবেন না।"
                    : "Open the original statement in Finance. Match the order, reference and gross amount before approving the payout."}
                </p>
              )}
              {[
                "gateway_status",
                "gateway_amount",
                "gateway_reference",
                "gateway_risk",
                "gateway_capture",
                "capture_review",
                "excess_refund",
                "provider_changed",
                "provider_unavailable",
              ].includes(key) && (
                <p>
                  {bn
                    ? "মূল পেমেন্ট ও ফেরতের রেকর্ড মিলিয়ে দেখুন। একই লেনদেন আবার করবেন না।"
                    : "Check the original payment and refund records before repeating any transaction."}
                </p>
              )}
              {["stock", "price", "sku", "duplicate_mapping"].includes(key) && (
                <p>
                  {bn
                    ? "স্টোরের ভ্যারিয়েশন ও নির্বাচিত শাখার স্টক মিলিয়ে নিন।"
                    : "Compare the store variation with the selected branch and its stock buffer."}
                </p>
              )}
              {sample && <span className="block text-slate-600">{sample}</span>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
