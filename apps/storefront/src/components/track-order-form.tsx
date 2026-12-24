"use client";
import { useExperience } from "./experience";

import { useState } from "react";
import { formatPrice } from "@/lib/format";

interface TrackedOrder {
  invoiceNumber: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string | null;
  total: number;
  createdAt: string;
  pickup?: {
    location: string | null;
    address: string | null;
    city: string | null;
    expiresAt: string | null;
    code: string | null;
  } | null;
  courier?: {
    name: string;
    status: string | null;
    returnStatus?: string | null;
    trackingNumber: string | null;
    trackingUrl: string | null;
  } | null;
}

const STATUS_LABELS: Record<string, string> = {
  pending: "Placed — awaiting confirmation",
  completed: "Confirmed",
  cancelled: "Cancelled",
  refunded: "Refunded",
};

const banglaStatus: Record<string, string> = {
  pending: "নিশ্চিতকরণের অপেক্ষায়",
  completed: "নিশ্চিত",
  confirmed: "নিশ্চিত",
  cancelled: "বাতিল",
  refunded: "টাকা ফেরত দেওয়া হয়েছে",
  paid: "পরিশোধিত",
  partial: "আংশিক পরিশোধিত",
  unpaid: "অপরিশোধিত",
  unfulfilled: "প্রস্তুতির অপেক্ষায়",
  processing: "প্রক্রিয়াধীন",
  packed: "প্যাক করা হয়েছে",
  ready_to_ship: "পাঠানোর জন্য প্রস্তুত",
  shipped: "পাঠানো হয়েছে",
  delivered: "পৌঁছে দেওয়া হয়েছে",
  failed: "ডেলিভারি ব্যর্থ",
  delivery_failed: "ডেলিভারি ব্যর্থ",
  returned: "ফেরত এসেছে",
  partially_returned: "আংশিক ফেরত",
  return_requested: "ফেরতের অনুরোধ করা হয়েছে",
  in_transit: "পথে আছে",
  received: "গ্রহণ করা হয়েছে",
  picked_up: "সংগৃহীত",
  ready_for_pickup: "সংগ্রহের জন্য প্রস্তুত",
};

export function TrackOrderForm({ storefrontId }: { storefrontId: number }) {
  const { bn } = useExperience();
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [phone, setPhone] = useState("");
  const [order, setOrder] = useState<TrackedOrder | null>(null);
  const [error, setError] = useState<"missing" | "network" | null>(null);
  const label = (key: string) => (bn ? banglaStatus[key] : undefined) ?? key.replaceAll("_", " ");
  const localTime = (value: string) => new Date(value).toLocaleString(bn ? "bn-BD" : "en-GB");
  const [busy, setBusy] = useState(false);

  async function lookup() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setOrder(null);
    try {
      const res = await fetch("/api/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storefrontId, invoiceNumber, phone }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        data?: TrackedOrder;
      } | null;
      if (res.ok && body?.ok && body.data) {
        setOrder(body.data);
      } else {
        setError(res.status === 404 ? "missing" : "network");
      }
    } catch {
      setError("network");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md px-4 py-12">
      <h1 className="text-2xl font-bold">{bn ? "অর্ডার ট্র্যাক করুন" : "Track your order"}</h1>
      <form
        className="sf-card mt-6 space-y-3 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          void lookup();
        }}
        onChange={() => {
          setOrder(null);
          setError(null);
        }}
      >
        <label className="block text-sm">
          {bn ? "অর্ডার নম্বর" : "Order number"}
          <input
            disabled={busy}
            className="sf-input mt-1"
            value={invoiceNumber}
            onChange={(event) => setInvoiceNumber(event.target.value)}
            placeholder="e.g. INV-1001"
          />
        </label>
        <label className="block text-sm">
          {bn ? "অর্ডারের ফোন নম্বর" : "Phone used at checkout"}
          <input
            disabled={busy}
            className="sf-input mt-1"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            inputMode="tel"
          />
        </label>
        <button
          type="submit"
          className="sf-btn w-full"
          disabled={busy || invoiceNumber.trim().length < 3 || phone.trim().length < 6}
        >
          {busy ? (bn ? "খোঁজা হচ্ছে…" : "Looking up…") : bn ? "অর্ডার খুঁজুন" : "Find my order"}
        </button>
        {error ? (
          <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
            {error === "missing"
              ? bn
                ? "এই তথ্য দিয়ে কোনো অর্ডার পাওয়া যায়নি।"
                : "No order matches those details."
              : bn
                ? "স্টোরে সংযোগ করা যায়নি। আবার চেষ্টা করুন।"
                : "We could not reach the store. Please try again."}
          </p>
        ) : null}
      </form>

      {order ? (
        <div role="status" className="sf-card mt-6 p-5 text-sm [overflow-wrap:anywhere]">
          <p className="font-mono text-base font-bold">{order.invoiceNumber}</p>
          <p className="mt-1">
            {bn ? "অবস্থা" : "Status"} ·{" "}
            <span className="font-semibold">
              {order.pickup && order.status === "pending"
                ? order.fulfillmentStatus === "ready_for_pickup" && order.pickup.code
                  ? bn
                    ? "সংগ্রহের জন্য প্রস্তুত"
                    : "Ready for pickup"
                  : order.pickup.expiresAt && new Date(order.pickup.expiresAt).getTime() <= Date.now()
                    ? bn
                      ? "সংরক্ষণের সময় শেষ"
                      : "Pickup hold expired"
                    : bn
                      ? "সংরক্ষিত · প্রস্তুতির অপেক্ষায়"
                      : "Reserved · awaiting pickup preparation"
                : order.fulfillmentStatus === "picked_up"
                  ? bn
                    ? "সংগৃহীত"
                    : "Picked up"
                  : bn
                    ? label(order.status)
                    : (STATUS_LABELS[order.status] ?? label(order.status))}
            </span>
          </p>
          <p>
            {bn ? "পেমেন্ট" : "Payment"} ·{" "}
            <span className="capitalize">{label(order.paymentStatus)}</span>
          </p>
          {order.fulfillmentStatus && !order.pickup ? (
            <p className="capitalize">
              {bn ? "ডেলিভারি" : "Fulfillment"} · {label(order.fulfillmentStatus)}
            </p>
          ) : null}
          {order.pickup && (
            <div className="mt-3 space-y-1 border-t pt-3">
              <p>
                {bn ? "সংগ্রহের স্থান" : "Pickup location"} ·{" "}
                {[order.pickup.location, order.pickup.address, order.pickup.city]
                  .filter(Boolean)
                  .join(", ")}
              </p>
              {order.pickup.code && (
                <>
                  <p>
                    {bn ? "সংগ্রহের কোড" : "Pickup code"} ·{" "}
                    <strong className="font-mono tracking-wider">{order.pickup.code}</strong>
                  </p>
                  <p>
                    {bn
                      ? (order.pickup.expiresAt
                          ? localTime(order.pickup.expiresAt) + " এর মধ্যে"
                          : "নির্ধারিত সময়ের মধ্যে") + " সংগ্রহ করুন এবং কাউন্টারে নগদ দিন।"
                      : "Collect by " +
                        (order.pickup.expiresAt
                          ? localTime(order.pickup.expiresAt)
                          : "the store’s pickup deadline") +
                        " and pay cash at the counter."}
                  </p>
                </>
              )}
            </div>
          )}
          {order.courier && (
            <div className="mt-3 space-y-1 border-t pt-3">
              <p>
                {order.courier.name}
                {order.courier.status && ` · ${label(order.courier.status)}`}
              </p>
              {order.courier.returnStatus && (
                <p>
                  {bn ? "কুরিয়ারে ফেরত" : "Courier return"} · {label(order.courier.returnStatus)}
                </p>
              )}
              {order.courier.trackingNumber && (
                <p>
                  {bn ? "ট্র্যাকিং কোড" : "Tracking code"}{" "}
                  <strong className="font-mono">{order.courier.trackingNumber}</strong>
                </p>
              )}
              {order.courier.trackingUrl && (
                <a
                  className="underline"
                  href={order.courier.trackingUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {bn ? "স্টেডফাস্টে ট্র্যাক করুন" : "Track with Steadfast"}
                </a>
              )}
            </div>
          )}
          <p className="mt-1 font-semibold">{formatPrice(order.total)}</p>
          <p className="mt-2 text-xs opacity-60">
            {bn ? "অর্ডারের সময়" : "Placed"} · {localTime(order.createdAt)}
          </p>
        </div>
      ) : null}
    </div>
  );
}
