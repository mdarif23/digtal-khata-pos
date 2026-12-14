"use client";
import { useBn } from "../locale";
import type { WebsiteCheckout } from "@/lib/api/integrations";

function localMinute(iso: string) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime())
    ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : "";
}

export function WebsiteCheckoutFields({
  value,
  change,
  branches,
  disabled,
}: {
  value: WebsiteCheckout;
  change: (next: WebsiteCheckout) => void;
  branches: { id: number; name: string }[];
  disabled: boolean;
}) {
  const bn = useBn();
  const t = (en: string, bd: string) => (bn ? bd : en);
  const field =
    "mt-1 block w-full min-w-0 rounded-lg border border-slate-300 bg-white p-2 text-slate-900";
  const update = (part: Partial<WebsiteCheckout>) => change({ ...value, ...part });
  const offer = value.promotion;
  const zones = value.zones ?? [];
  function editZone(index: number, change: Partial<(typeof zones)[number]>) {
    update({ zones: zones.map((z, i) => (i === index ? { ...z, ...change } : z)) });
  }
  const selected = value.branches;
  const list = [
    ...branches,
    ...selected
      .filter((id) => !branches.some((s) => s.id === id))
      .map((id) => ({ id, name: t("Unavailable branch", "অনুপলব্ধ শাখা") + " #" + id })),
  ];
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4 border-t border-slate-200 pt-3 text-sm">
      <legend className="font-semibold">
        {t("Website checkout · API v2", "ওয়েবসাইট চেকআউট · API v2")}
      </legend>
      <div className="grid gap-3 md:grid-cols-3">
        <label>
          {t("Delivery per shipment (৳)", "প্রতি চালানে ডেলিভারি (৳)")}
          <input
            className={field}
            type="number"
            min="0"
            max="1000000"
            required
            step="0.01"
            value={value.deliveryFee}
            onChange={(e) => update({ deliveryFee: Number(e.target.value) })}
          />
        </label>
        <label>
          {t("Free delivery from (৳)", "ফ্রি ডেলিভারি শুরু (৳)")}
          <input
            className={field}
            type="number"
            min="0"
            max="1000000"
            step="0.01"
            placeholder={t("Off", "বন্ধ")}
            value={value.freeFrom ?? ""}
            onChange={(e) => update({ freeFrom: e.target.value === "" ? null : Number(e.target.value) })}
          />
        </label>
        <label>
          {t("Tax (%)", "কর (%)")}
          <input
            className={field}
            type="number"
            min="0"
            max="100"
            required
            step="0.01"
            value={value.taxPercent}
            onChange={(e) => update({ taxPercent: Number(e.target.value) })}
          />
        </label>
      </div>
      <p>
        {t(
          "Tax and free delivery use each shipment’s discounted subtotal. Leave the threshold blank to always charge delivery.",
          "প্রতি চালানে ছাড়ের পর পণ্যের দামে কর ও ফ্রি ডেলিভারি হিসাব হয়। সবসময় চার্জ নিতে সীমা খালি রাখুন।",
        )}
      </p>
      <div className="space-y-2 rounded-lg border p-3">
        <h5 className="font-medium">{t("Delivery areas", "ডেলিভারি এলাকা")}</h5>
        <p>
          {zones.length
            ? t(
                "Only listed areas are available. Their rates replace the standard delivery fee. Your website must send the selected area.",
                "শুধু তালিকার এলাকায় ডেলিভারি হবে। সাধারণ ফির বদলে এলাকার ফি প্রযোজ্য। ওয়েবসাইট থেকে এলাকা পাঠাতে হবে।",
              )
            : t(
                "The standard rate applies everywhere. Add areas after your developer supports shippingArea.",
                "সব জায়গায় সাধারণ ফি প্রযোজ্য। ডেভেলপার shippingArea চালু করার পরে এলাকা যোগ করুন।",
              )}
        </p>
        {zones.map((zone, i) => (
          <fieldset key={i} className="grid gap-2 border-t py-2 sm:grid-cols-2">
            <legend>
              {t("Area", "এলাকা")} {i + 1}
            </legend>
            <label>
              {t("Area name", "এলাকার নাম")}
              <input
                className={field}
                required
                name="deliveryArea"
                maxLength={100}
                value={zone.area}
                onChange={(e) => editZone(i, { area: e.target.value })}
              />
            </label>
            <label>
              {t("Delivery fee (৳)", "ফি (৳)")}
              <input
                className={field}
                type="number"
                min={0}
                max={1000000}
                required
                step="0.01"
                value={zone.fee}
                onChange={(e) => editZone(i, { fee: Number(e.target.value) })}
              />
            </label>
            <label>
              {t("Free from (৳)", "ফ্রি শুরু (৳)")}
              <input
                className={field}
                type="number"
                min={0}
                max={1000000}
                step="0.01"
                placeholder={t("Off", "বন্ধ")}
                value={zone.freeFrom ?? ""}
                onChange={(e) =>
                  editZone(i, { freeFrom: e.target.value === "" ? null : Number(e.target.value) })
                }
              />
            </label>
            <label>
              {t("Estimated days", "আনুমানিক দিন")}
              <input
                className={field}
                type="number"
                required
                min={1}
                max={90}
                value={zone.days}
                onChange={(e) => editZone(i, { days: Number(e.target.value) })}
              />
            </label>
            <button
              type="button"
              className="text-left text-red-800 underline"
              onClick={() => update({ zones: zones.filter((_, n) => n !== i) })}
            >
              {t("Remove area", "এলাকা সরান")}
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          className="rounded-lg border bg-white px-3 py-2 font-medium"
          disabled={zones.length >= 50}
          onClick={() =>
            update({
              zones: [...zones, { area: "", fee: value.deliveryFee, freeFrom: value.freeFrom, days: 3 }],
            })
          }
        >
          {t("Add delivery area", "ডেলিভারি এলাকা যোগ করুন")}
        </button>
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={!!offer}
          onChange={(e) =>
            update({
              promotion: e.target.checked
                ? { code: "", percent: 10, until: new Date(Date.now() + 7 * 86400000).toISOString() }
                : null,
            })
          }
        />
        {t("Offer a discount code", "ডিসকাউন্ট কোড দিন")}
      </label>
      {offer && (
        <div className="grid gap-3 md:grid-cols-3">
          <label>
            {t("Code", "কোড")}
            <input
              required
              className={field}
              value={offer.code}
              minLength={3}
              maxLength={32}
              placeholder="WEB10"
              pattern="[A-Za-z0-9_\-]{3,32}"
              onChange={(e) => update({ promotion: { ...offer, code: e.target.value.toUpperCase() } })}
            />
          </label>
          <label>
            {t("Discount (%)", "ছাড় (%)")}
            <input
              required
              className={field}
              type="number"
              min="1"
              max="99"
              value={offer.percent || ""}
              onChange={(e) => update({ promotion: { ...offer, percent: Number(e.target.value) } })}
            />
          </label>
          <label>
            {t("Ends (local time)", "শেষ (স্থানীয় সময়)")}
            <input
              className={field}
              required
              type="datetime-local"
              value={localMinute(offer.until)}
              onChange={(e) =>
                update({
                  promotion: {
                    ...offer,
                    until: e.target.value ? new Date(e.target.value).toISOString() : "",
                  },
                })
              }
            />
          </label>
        </div>
      )}
      <label className="block">
        {t("SSLCommerz return website", "SSLCommerz ফেরত ওয়েবসাইট")}
        <input
          type="url"
          className={field}
          placeholder="https://shop.example.com"
          maxLength={255}
          value={value.returnOrigin ?? ""}
          onChange={(e) => update({ returnOrigin: e.target.value || null })}
          onBlur={(e) => update({ returnOrigin: e.target.value.trim().replace(/\/$/, "") || null })}
        />
      </label>
      <p className="break-words">
        {t(
          "Use an HTTPS origin without a path. Configure the payment provider and grant payments:write on the site’s server key. Leave blank to disable new online payments.",
          "পাথ ছাড়া HTTPS ঠিকানা দিন। পেমেন্ট সেবার সেটিংস ও সাইটের সার্ভার কীতে payments:write চালু করুন। নতুন অনলাইন পেমেন্ট বন্ধ রাখতে খালি রাখুন।",
        )}
      </p>
      <div className="space-y-2">
        <h4 className="font-semibold">
          {t("Split delivery · cash on delivery", "একাধিক চালান · ক্যাশ অন ডেলিভারি")}
        </h4>
        <p>
          {t(
            "The main branch fills orders first. Select up to seven more in priority order. Clear all to turn off split checkout.",
            "মূল শাখা আগে পণ্য দেবে। অগ্রাধিকার অনুযায়ী আরও সাতটি শাখা বাছুন। বন্ধ করতে সব টিক সরান।",
          )}
        </p>
        {list.map((s) => {
          const rank = selected.indexOf(s.id);
          return (
            <label key={s.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={rank >= 0}
                disabled={rank < 0 && selected.length >= 7}
                onChange={(e) =>
                  update({
                    branches: e.target.checked
                      ? [...selected, s.id]
                      : selected.filter((id) => id !== s.id),
                  })
                }
              />
              {rank >= 0 ? rank + 2 + ". " : ""}
              {s.name}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
