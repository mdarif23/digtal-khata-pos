"use client";
import { useExperience } from "./experience";

import { bestZone } from "@/lib/purchase-options";
import { useTrackedCheckout } from "./analytics-beacon";
import { sessionFor } from "@/lib/analytics";
import type { CheckoutQuote } from "@/lib/backend";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useCartReview } from "./use-cart-review";
import { useCart } from "./cart-context";
import { useShopper } from "./shopper-context";
import { formatPrice } from "@/lib/format";

interface Zone {
  id: number;
  name: string;
  areas: string[];
  remoteFee?: number;
  rate: string | number;
  freeThreshold: string | number | null;
  estimatedDaysMin: number | null;
  estimatedDaysMax: number | null;
}

interface PlacedOrder {
  saleId: number;
  codConfirmBy?: string | null;
  invoiceNumber: string;
  total: number;
  refundDeliveryOnFullReturn?: boolean;
  deliveryFee: number;
}

/**
 * Hosted checkout. Lines are revalidated server-side — prices, stock and the
 * delivery fee shown here are recomputed by the backend before the order is
 * created, and compared with the prices and total reviewed by the shopper.
 */
export function CheckoutForm({
  pages = [],
  phone,
  refundDeliveryOnFullReturn = false,
  storefrontId,
  zones,
  storePickupEnabled,
  pickupLocation: defaultLocation,
  pickupBranches = [],
  gatewayUnavailable,
  paymentMethods,
  returnOrigin,
}: {
  pages?: { slug: string; title: string }[];
  phone?: string;
  refundDeliveryOnFullReturn?: boolean;
  storefrontId: number;
  zones: Zone[];
  storePickupEnabled: boolean;
  pickupBranches?: import("@/lib/backend").TenantConfig["pickupBranches"];
  pickupLocation: {
    name: string;
    address: string | null;
    city: string | null;
    hours?: string;
    instructions?: string;
    preparationMinutes?: number;
    holdHours?: number;
    readyHours?: number;
  } | null;
  gatewayUnavailable: boolean;
  paymentMethods: Array<{ method: string; label: string | null }>;
  returnOrigin: string;
}) {
  const { items, ready, clear, subtotal } = useCart();
  const { bn, settings, member, send, source, campaign, referral, consent } = useExperience();
  const [coupon, setCoupon] = useState("");
  useEffect(() => {
    if (!member?.recovery || !ready || !items.length) return;
    let last = Date.now();
    void send("checkout");
    const touch = () => {
      if (Date.now() - last > 60000) {
        last = Date.now();
        void send("checkout");
      }
    };
    window.addEventListener("input", touch);
    return () => window.removeEventListener("input", touch);
  }, [member?.recovery, ready, items, send]);
  const tracking = useTrackedCheckout(ready && items.length > 0);
  const { token: shopperToken } = useShopper();
  const [branch, selectBranch] = useState(pickupBranches[0]?.id);
  const chosen = pickupBranches.find((b) => b.id === branch);
  const pickupLocation = chosen
    ? {
        ...defaultLocation,
        ...chosen,
        hours: chosen.rule
          ? chosen.rule.open + "–" + chosen.rule.cutoff + " (Dhaka)"
          : defaultLocation?.hours,
      }
    : defaultLocation;
  const coverage = [
    ...new Set(
      zones.flatMap((z) => z.areas).filter((a) => a !== "*" && a.toLowerCase() !== "outside dhaka"),
    ),
  ];
  const [sessionFailed, setSessionFailed] = useState(false);
  const serialCart = items.some((i) => i.serial);
  const [preferredPayment, setPaymentMethod] = useState<string>(paymentMethods[0]?.method ?? "");
  const [form, setForm] = useState({
    name: "",
    phone: "",
    email: "",
    address: "",
    division: "",
    thana: "",
    landmark: "",
    city: "",
    area: "",
    note: "",
  });
  const match = bestZone(zones, form.city, form.area, form.thana);
  const deliveryZoneId = match ?? null;
  const [storePickup, setStorePickup] = useState(storePickupEnabled && zones.length === 0);
  const review = useCartReview(
    storefrontId,
    items,
    storePickup ? branch : undefined,
    storePickup ? null : deliveryZoneId,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<PlacedOrder | null>(null);
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);
  const [updatedQuote, setUpdatedQuote] = useState<(CheckoutQuote & { key: string }) | null>(null);
  const paymentMethod = serialCart
    ? paymentMethods.some((m) => m.method === "cod")
      ? "cod"
      : ""
    : preferredPayment;
  const priceKey = JSON.stringify([
    items.map((item) => [item.variantId, item.quantity]),
    storePickup,
    deliveryZoneId,
    form.area,
    form.city,
    form.thana,
    branch,
    paymentMethod,
    coupon,
    shopperToken,
  ]);
  const reviewedQuote = updatedQuote?.key === priceKey ? updatedQuote : null;

  const selectedZone = zones.find((zone) => zone.id === deliveryZoneId);
  const estimatedFee = storePickup
    ? 0
    : selectedZone
      ? Number(selectedZone.remoteFee ?? 0) +
        (selectedZone.freeThreshold !== null && subtotal >= Number(selectedZone.freeThreshold)
          ? 0
          : Number(selectedZone.rate))
      : null;

  async function submit() {
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        coupon: coupon.trim() || undefined,
        source,
        campaign,
        referral,
        consent,
        storefrontId,
        customer: {
          name: form.name,
          phone: form.phone,
          ...(form.email ? { email: form.email } : {}),
          ...(!storePickup && {
            division: form.division,
            thana: form.thana,
            landmark: form.landmark,
            address: form.address,
            city: form.city,
            ...(form.area ? { area: form.area } : {}),
          }),
          ...(form.note ? { note: form.note } : {}),
        },
        lines: items.map((item) => ({
          variantId: item.variantId,
          quantity: item.quantity,
        })),
        deliveryZoneId: storePickup ? null : deliveryZoneId,
        storePickup,
        ...(storePickup && { pickupBranchId: branch }),
        paymentMethod: storePickup ? "cod" : paymentMethod,
        // Only a gateway redirect needs a return URL. Cash and pickup stay on this page.
        ...(!storePickup && paymentMethod === "sslcommerz" ? { returnOrigin } : {}),
        ...(shopperToken ? { shopperToken } : {}),
      };
      const fingerprint = JSON.stringify(payload);
      const attemptKey = "store-checkout-" + storefrontId;
      if (submission.current?.fingerprint !== fingerprint) {
        const attempt = {
          fingerprint,
          key:
            globalThis.crypto?.randomUUID?.() ??
            `cart-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        };
        // A lost response can survive a reload. Never persist the form or shopper token.
        try {
          const digest = Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fingerprint))),
          ).join(".");
          const previous = JSON.parse(sessionStorage.getItem(attemptKey) ?? "null");
          if (
            previous?.digest === digest &&
            typeof previous.key === "string" &&
            previous.until > Date.now()
          )
            attempt.key = previous.key;
          sessionStorage.setItem(
            attemptKey,
            JSON.stringify({ digest, key: attempt.key, until: Date.now() + 86400000 }),
          );
        } catch {
          /* Fall back to the in-memory key when browser storage is blocked. */
        }
        submission.current = attempt;
      }
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...payload,
          storefrontSession: tracking ? sessionFor(tracking) : undefined,
          idempotencyKey: submission.current.key,
          reviewedFullReturn: reviewedQuote?.refundDeliveryOnFullReturn ?? refundDeliveryOnFullReturn,
          reviewedLines:
            reviewedQuote?.lines ?? items.map((i) => ({ variantId: i.variantId, unitPrice: i.price })),
          reviewedTotal:
            reviewedQuote?.total ?? Math.round((subtotal + (estimatedFee ?? 0)) * 100) / 100,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        code?: string;
        data?: PlacedOrder;
        quote?: CheckoutQuote;
      } | null;
      const data = body?.data as (PlacedOrder & { payment?: { gatewayUrl?: string } }) | undefined;
      if ((res.ok && body?.ok && data) || body?.code === "GATEWAY_UNAVAILABLE") {
        try {
          sessionStorage.removeItem(attemptKey);
        } catch {}
      }
      if (res.ok && body?.ok && data?.payment?.gatewayUrl) {
        // Online payment: send the shopper to the gateway. Verification
        // happens server-side after the redirect/IPN — never here.
        try {
          sessionStorage.setItem(
            "payment-cart-" + storefrontId,
            JSON.stringify({ saleId: data.saleId, items }),
          );
        } catch {}
        clear();
        window.location.href = data.payment.gatewayUrl;
        return;
      }
      if (res.ok && body?.ok && data) {
        setPlaced(data);
        clear();
      } else {
        if (body?.code === "GATEWAY_UNAVAILABLE") {
          submission.current = null;
          setSessionFailed(true);
          setPaymentMethod("");
        }
        if (res.status === 409 && body?.quote) setUpdatedQuote({ key: priceKey, ...body.quote });
        setError(
          bn && body?.quote
            ? "মূল্য পরিবর্তন হয়েছে। নতুন মোট যাচাই করুন।"
            : (body?.message ?? "Checkout failed. Please try again."),
        );
      }
    } catch {
      setError(
        bn
          ? "অর্ডারের অবস্থা জানা যায়নি। একই তথ্য দিয়ে আবার চেষ্টা করুন।"
          : "Order status unknown. Retry with the same details or check with the store.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (placed) {
    return (
      <div className="mt-8 rounded-2xl border border-emerald-200 bg-emerald-50 p-8 text-center">
        <p className="text-3xl">🎉</p>
        <h2 className="mt-2 text-xl font-bold text-emerald-900">
          {placed.codConfirmBy
            ? bn
              ? "দোকানের অনুমোদনের অপেক্ষায়"
              : "Awaiting store confirmation"
            : bn
              ? "অর্ডার করা হয়েছে!"
              : "Order placed!"}
        </h2>
        {placed.codConfirmBy && (
          <p>
            Stock is held until {new Date(placed.codConfirmBy).toLocaleString()}. Your order expires if
            the store does not confirm it.
          </p>
        )}
        <p className="mt-2 text-sm text-emerald-800">
          {bn ? "আপনার অর্ডার নম্বর" : "Your order number is"}{" "}
          <span className="font-mono font-bold">{placed.invoiceNumber}</span>.
          {bn
            ? storePickup
              ? " সংগ্রহের কোডের জন্য অর্ডার দেখুন।"
              : " ডেলিভারির জন্য আমরা ফোন করব।"
            : storePickup
              ? " Check tracking for your pickup code before going to the store."
              : ` We will contact you at ${form.phone} to confirm delivery${placed.deliveryFee > 0 ? ` (delivery ${formatPrice(placed.deliveryFee)})` : ""}.`}
        </p>
        <p className="mt-1 text-sm text-emerald-800">
          {bn ? "মোট মূল্য" : "Order total:"} <strong>{formatPrice(placed.total)}</strong> ·{" "}
          {storePickup
            ? bn
              ? "সংগ্রহের সময় নগদ দিন"
              : "Pay cash at pickup"
            : bn
              ? "ডেলিভারির সময় নগদ দিন"
              : "Pay cash on delivery"}
        </p>
        <Link href="/orders/track" className="sf-btn mt-6 inline-flex">
          {bn ? "অর্ডার ট্র্যাক করুন" : "Track your order"}
        </Link>
      </div>
    );
  }

  if (ready && items.length === 0) {
    return (
      <div className="py-16 text-center">
        <p className="text-sm opacity-70">Your cart is empty.</p>
        <Link href="/products" className="sf-btn mt-4 inline-flex">
          {bn ? "পণ্য দেখুন" : "Browse products"}
        </Link>
      </div>
    );
  }

  const covered = !!match;
  const canSubmit =
    !review.message &&
    (storePickup ? review.canPickup : !!paymentMethod && covered) &&
    form.name.trim().length >= 2 &&
    form.phone.trim().length >= 6 &&
    (storePickup ||
      (form.address.trim().length >= 4 && form.city.trim().length >= 1 && deliveryZoneId !== null)) &&
    !submitting;

  return (
    <div className="mt-6 grid gap-8 lg:grid-cols-[1fr_320px]">
      <div className="space-y-4">
        {review.message && (
          <p role="status">
            {review.message}{" "}
            <a className="underline" href="/cart">
              Review cart
            </a>{" "}
            <button onClick={review.retry}>{bn ? "আবার চেষ্টা করুন" : "Retry"}</button>
          </p>
        )}
        {(gatewayUnavailable || sessionFailed) && (
          <p role="status">
            Online payment is temporarily unavailable.{" "}
            {paymentMethods.some((m) => m.method === "cod") ? "Choose cash instead." : ""}
          </p>
        )}
        {sessionFailed && (
          <button
            className="underline"
            onClick={() => {
              setSessionFailed(false);
              review.retry();
            }}
          >
            Retry online payment
          </button>
        )}
        {!storePickup && !paymentMethods.length && <p role="alert">Delivery checkout is unavailable.</p>}
        {storePickup && !review.message && !review.canPickup && (
          <p role="alert">An item requires delivery. Choose delivery or edit your cart.</p>
        )}
        {!storePickup && form.city && !covered && (
          <p role="alert">
            {bn
              ? "এই এলাকায় ডেলিভারি নেই। ঠিকানা যাচাই করুন অথবা দোকান থেকে সংগ্রহ করুন।"
              : "Delivery unavailable. Check the district and area below or switch to pickup."}
          </p>
        )}
        <fieldset className="sf-card space-y-3 p-5" disabled={submitting}>
          <legend className="px-1 text-sm font-semibold">
            {storePickup
              ? bn
                ? "যোগাযোগ"
                : "Pickup contact"
              : bn
                ? "ডেলিভারির বিবরণ"
                : "Delivery details"}
          </legend>
          {!storePickup && member && (
            <div className="flex flex-wrap gap-2">
              {member.addresses.map((a, i) => (
                <button
                  type="button"
                  key={i}
                  className="underline"
                  onClick={() => setForm({ ...form, ...a })}
                >
                  {bn ? "ব্যবহার করুন" : "Use"} {a.address}, {a.city}
                </button>
              ))}
              {member.addresses.length < 5 && (
                <button
                  type="button"
                  disabled={!form.address.trim() || !form.city.trim()}
                  className="underline disabled:opacity-50"
                  onClick={() => {
                    const { address, area, city, division, thana, landmark } = form;
                    void send("addresses", {
                      addresses: [
                        ...member.addresses,
                        { address, area, city, division, thana, landmark },
                      ],
                    });
                  }}
                >
                  {bn ? "ঠিকানা সংরক্ষণ" : "Save current address"}
                </button>
              )}
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              {bn ? "পুরো নাম *" : "Full name *"}
              <input
                className="sf-input mt-1"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                autoComplete="name"
                required
              />
            </label>
            <label className="block text-sm">
              {bn ? "ফোন *" : "Phone *"}
              <input
                className="sf-input mt-1"
                value={form.phone}
                onChange={(event) => setForm({ ...form, phone: event.target.value })}
                autoComplete="tel"
                inputMode="tel"
                required
              />
            </label>
          </div>
          {!storePickup && (
            <>
              <label className="block text-sm">
                {bn ? "ঠিকানা *" : "Address *"}
                <textarea
                  className="sf-input mt-1"
                  rows={2}
                  value={form.address}
                  onChange={(event) => setForm({ ...form, address: event.target.value })}
                  autoComplete="street-address"
                  required
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  {bn ? "বিভাগ" : "Division"}
                  <input
                    className="sf-input mt-1"
                    list="divisions"
                    value={form.division}
                    onChange={(e) => setForm({ ...form, division: e.target.value })}
                  />
                  <datalist id="divisions">
                    {[
                      "Barishal",
                      "Chattogram",
                      "Dhaka",
                      "Khulna",
                      "Mymensingh",
                      "Rajshahi",
                      "Rangpur",
                      "Sylhet",
                    ].map((d) => (
                      <option key={d}>{d}</option>
                    ))}
                  </datalist>
                </label>
                <datalist id="districts">
                  {Array.from(new Set(coverage.map((a) => a.split("/")[0]))).map((a) => (
                    <option key={a}>{a}</option>
                  ))}
                </datalist>
                <datalist id="localities">
                  {coverage.map((a) => (
                    <option key={a}>{a.split("/").at(-1)}</option>
                  ))}
                </datalist>
                <label className="block text-sm">
                  {bn ? "উপজেলা / থানা" : "Upazila / thana"}
                  <input
                    className="sf-input mt-1"
                    list="localities"
                    value={form.thana}
                    onChange={(e) => setForm({ ...form, thana: e.target.value })}
                  />
                </label>
                <label className="block text-sm">
                  {bn ? "কাছের পরিচিত স্থান (ঐচ্ছিক)" : "Landmark (optional)"}
                  <input
                    className="sf-input mt-1"
                    value={form.landmark}
                    onChange={(e) => setForm({ ...form, landmark: e.target.value })}
                  />
                </label>
                <label className="block text-sm">
                  {bn ? "জেলা / শহর *" : "District / city *"}
                  <input
                    className="sf-input mt-1"
                    list="districts"
                    value={form.city}
                    onChange={(event) => setForm({ ...form, city: event.target.value })}
                    autoComplete="address-level2"
                    required
                  />
                </label>
                <label className="block text-sm">
                  {bn ? "এলাকা" : "Area"}
                  <input
                    className="sf-input mt-1"
                    list="localities"
                    value={form.area}
                    onChange={(event) => setForm({ ...form, area: event.target.value })}
                  />
                </label>
              </div>
            </>
          )}
          <label className="block text-sm">
            {bn ? "ইমেইল (ঐচ্ছিক)" : "Email (optional)"}
            <input
              className="sf-input mt-1"
              type="email"
              value={form.email}
              onChange={(event) => setForm({ ...form, email: event.target.value })}
              autoComplete="email"
            />
          </label>
          <label className="block text-sm">
            {storePickup
              ? bn
                ? "সংগ্রহের নির্দেশনা (ঐচ্ছিক)"
                : "Pickup notes (optional)"
              : bn
                ? "ডেলিভারির নির্দেশনা (ঐচ্ছিক)"
                : "Delivery instructions (optional)"}
            <input
              className="sf-input mt-1"
              value={form.note}
              onChange={(event) => setForm({ ...form, note: event.target.value })}
              maxLength={500}
            />
          </label>
        </fieldset>

        <fieldset className="sf-card space-y-2 p-5" disabled={submitting}>
          <legend className="px-1 text-sm font-semibold">
            {bn ? "পণ্য গ্রহণের উপায়" : "Fulfillment method"}
          </legend>
          {storePickupEnabled ? (
            <label className="flex items-center gap-2 rounded-lg border p-3 text-sm">
              <input
                type="radio"
                name="delivery"
                checked={storePickup}

                onChange={() => setStorePickup(true)}
              />
              <span>
                {bn ? "দোকান থেকে সংগ্রহ" : "Store pickup"}
                {pickupLocation ? ` · ${pickupLocation.name}` : ""}
                {pickupLocation && (
                  <span className="block text-xs">
                    {pickupLocation.hours} · Preparation {pickupLocation.preparationMinutes} min ·
                    Reserved for {pickupLocation.holdHours} h, then {pickupLocation.readyHours} h from
                    ready. {pickupLocation.instructions}
                  </span>
                )}
                {pickupLocation && (pickupLocation.address || pickupLocation.city) && (
                  <span className="block text-xs opacity-70">
                    {[pickupLocation.address, pickupLocation.city].filter(Boolean).join(", ")}
                  </span>
                )}
              </span>
            </label>
          ) : null}
          {storePickup && pickupBranches.length > 0 && (
            <label className="block text-sm">
              {bn ? "সংগ্রহের শাখা" : "Pickup branch"}
              <select
                className="sf-input"
                value={branch}
                onChange={(e) => selectBranch(Number(e.target.value))}
              >
                {pickupBranches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} {b.rule ? b.rule.open + "–" + b.rule.cutoff : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {storePickup && zones.length > 0 && (
            <button type="button" className="sf-btn-outline" onClick={() => setStorePickup(false)}>
              {bn ? "ডেলিভারি নিন" : "Switch to delivery"}
            </button>
          )}
          {zones.map((zone) => (
            <label
              key={zone.id}
              className={`flex items-center gap-2 rounded-lg border p-3 text-sm ${storePickup ? "" : deliveryZoneId === zone.id ? "border-[var(--sf-primary)]" : ""}`}
            >
              <input
                type="radio"
                name="delivery"
                disabled={zone.id !== deliveryZoneId}
                checked={!storePickup && deliveryZoneId === zone.id}
                onChange={() => {
                  setStorePickup(false);
                  if (match !== zone.id) setError("Your address determines the delivery zone.");
                }}
              />
              <span className="flex-1">
                <span className="font-medium">{zone.name}</span>
                {!!zone.remoteFee && (
                  <small>
                    {" "}
                    + ৳{zone.remoteFee}{" "}
                    {bn ? "অতিরিক্ত ফি (সবসময় প্রযোজ্য)" : "remote fee (always applies)"}
                  </small>
                )}
                {zone.areas.length > 0 ? (
                  <span className="ml-2 text-xs opacity-60">{zone.areas.join(", ")}</span>
                ) : null}
                {zone.estimatedDaysMin !== null || zone.estimatedDaysMax !== null ? (
                  <span className="ml-2 text-xs opacity-60">
                    (
                    {[zone.estimatedDaysMin, zone.estimatedDaysMax]
                      .map((n) =>
                        n === null
                          ? "?"
                          : new Date(Date.now() + n * 86400000).toLocaleDateString(
                              bn ? "bn-BD" : "en-GB",
                              { day: "numeric", month: "short", timeZone: "Asia/Dhaka" },
                            ),
                      )
                      .join(" – ")}
                    )
                  </span>
                ) : null}
              </span>
              <span className="font-semibold">
                {zone.freeThreshold !== null
                  ? `৳${Number(zone.rate).toLocaleString()} (${bn ? "বিনামূল্যে যদি বেশি হয়" : "free over"} ৳${Number(zone.freeThreshold).toLocaleString()})`
                  : `৳${Number(zone.rate).toLocaleString()}`}
              </span>
            </label>
          ))}
          {zones.length === 0 && !storePickupEnabled ? (
            <p className="text-sm text-amber-700">
              This store has not configured delivery yet — contact the store to order.
            </p>
          ) : null}
        </fieldset>

        <fieldset className="sf-card space-y-2 p-5" disabled={submitting}>
          <legend className="px-1 text-sm font-semibold">{bn ? "পরিশোধ" : "Payment"}</legend>
          {storePickup ? (
            <p className="text-sm">
              {bn ? "সংগ্রহের সময় নগদ দিন।" : "Pay cash when you collect your order."}
            </p>
          ) : (
            paymentMethods
              .filter((m) =>
                serialCart ? m.method === "cod" : !sessionFailed || m.method !== "sslcommerz",
              )
              .map((method) => (
                <label
                  key={method.method}
                  className={`flex items-center gap-2 rounded-lg border p-3 text-sm ${paymentMethod === method.method ? "border-[var(--sf-primary)]" : ""}`}
                >
                  <input
                    type="radio"
                    name="payment"
                    checked={paymentMethod === method.method}
                    onChange={() => setPaymentMethod(method.method)}
                  />
                  {method.label ??
                    (method.method === "cod"
                      ? bn
                        ? "ক্যাশ অন ডেলিভারি"
                        : "Cash on delivery"
                      : bn
                        ? "অনলাইন পেমেন্ট"
                        : "Online payment")}
                  <span className="ml-auto text-xs opacity-60">
                    {method.method === "cod"
                      ? bn
                        ? "ডেলিভারির সময় দিন"
                        : "pay on delivery"
                      : bn
                        ? "এখন পরিশোধ করুন"
                        : "pay now"}
                  </span>
                </label>
              ))
          )}
        </fieldset>
      </div>

      <aside className="sf-card h-fit p-5 lg:sticky lg:top-6">
        {settings?.coupons && (
          <label className="mb-4 block text-sm">
            {bn ? "কুপন কোড" : "Coupon code"}
            <input
              className="sf-input"
              maxLength={60}
              disabled={submitting}
              value={coupon}
              onChange={(e) => setCoupon(e.target.value)}
            />
            <small>
              {bn
                ? "ছাড় প্রযোজ্য হলে নতুন মোট নিশ্চিত করুন"
                : "Confirm any discount before placing the order."}
            </small>
          </label>
        )}
        <h2 className="text-sm font-semibold uppercase tracking-wide opacity-60">
          {bn ? "অর্ডারের সারাংশ" : "Order summary"}
        </h2>
        <ul className="mt-3 space-y-2 text-sm">
          {items.map((item) => (
            <li key={item.variantId} className="flex justify-between gap-2">
              <span className="min-w-0 flex-1 truncate">
                {item.name} × {item.quantity}
              </span>
              <span>
                {formatPrice(
                  reviewedQuote?.lines.find((line) => line.variantId === item.variantId)?.lineTotal ??
                    item.price * item.quantity,
                )}
              </span>
            </li>
          ))}
        </ul>
        <div className="mt-4 space-y-1 border-t border-black/10 pt-3 text-sm">
          <div className="flex justify-between">
            <span>{bn ? "উপমোট" : "Subtotal"}</span>
            <span>{formatPrice(reviewedQuote?.subtotal ?? subtotal)}</span>
          </div>
          <div className="flex justify-between">
            <span>{bn ? "ডেলিভারি" : "Delivery"}</span>
            <span>
              {reviewedQuote
                ? reviewedQuote.deliveryFee === 0
                  ? bn
                    ? "বিনামূল্যে"
                    : "Free"
                  : formatPrice(reviewedQuote.deliveryFee)
                : storePickup
                  ? bn
                    ? "বিনামূল্যে"
                    : "Free"
                  : estimatedFee === null
                    ? "—"
                    : estimatedFee === 0
                      ? bn
                        ? "বিনামূল্যে"
                        : "Free"
                      : formatPrice(estimatedFee)}
            </span>
          </div>
          {!!reviewedQuote?.couponDiscount && (
            <p>
              {bn ? "ছাড়" : "Discount"} −{formatPrice(reviewedQuote.couponDiscount)}
            </p>
          )}
          <div aria-live="polite" aria-atomic="true" className="flex flex-wrap justify-between gap-1 text-base font-bold">
            <span>{bn ? "সর্বমোট" : "Total"}</span>
            <span>
              {formatPrice(reviewedQuote?.total ?? subtotal + (storePickup ? 0 : (estimatedFee ?? 0)))}
            </span>
          </div>
          {!storePickup && (reviewedQuote?.deliveryFee ?? estimatedFee ?? 0) > 0 && (
            <p className="text-sm leading-5">
              {(reviewedQuote?.refundDeliveryOnFullReturn ?? refundDeliveryOnFullReturn)
                ? (bn ? "সব পণ্য ফেরত দিলে ডেলিভারি ফি পুরো ফেরত পাবেন।" : "Delivery is refunded in full when all items are returned.")
                : bn ? "পণ্য ফেরতের টাকা গণনায় ডেলিভারি ফির আনুপাতিক অংশ অন্তর্ভুক্ত থাকে। ফেরতের শর্ত জানতে দোকানের সঙ্গে যোগাযোগ করুন।" : "Item refunds include a proportional share of delivery. Check with the store for return eligibility."}
            </p>
          )}
          <p className="text-sm">
            {storePickup
              ? bn
                ? "সংগ্রহের সময় নগদ দিন।"
                : "Pay cash at collection."
              : paymentMethod === "sslcommerz"
                ? bn
                  ? "নিরাপদ পেমেন্ট পেজে যান।"
                  : "Continue to the secure payment page."
                : bn
                  ? "পণ্য পেয়ে নগদ দিন।"
                  : "Pay cash when your order arrives."}
          </p>
        </div>
        <nav aria-label={bn ? "দোকানের নীতি ও সহায়তা" : "Store policies and support"} className="mt-3 flex flex-wrap gap-3 text-sm underline">
          {pages
            .filter((p) =>
              /policy|privacy|terms|return|refund|shipping|contact|delivery|exchange/.test(p.slug),
            )
            .map((p) => (
              <Link target="_blank" key={p.slug} href={"/pages/" + p.slug}>
                {p.title}
              </Link>
            ))}
          {phone && <a href={"tel:" + phone}>{phone}</a>}
          {settings?.support && (
            <a href={settings.support} target="_blank" rel="noreferrer">
              {bn ? "সহায়তা" : "Chat with store"}
            </a>
          )}
        </nav>
        {error ? (
          <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          className="sf-btn mt-4 w-full"
          disabled={!canSubmit || submitting || items.length === 0}
          onClick={() => void submit()}
        >
          {submitting
            ? bn
              ? "অর্ডার হচ্ছে…"
              : "Placing order…"
            : reviewedQuote
              ? bn
                ? "নতুন মোট নিশ্চিত করুন"
                : "Confirm updated total"
              : bn
                ? "অর্ডার করুন"
                : "Place order"}
        </button>
      </aside>
    </div>
  );
}
