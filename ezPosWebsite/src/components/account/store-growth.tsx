"use client";
import { useEffect, useState } from "react";
import { growthRequest, STOREFRONT_BASE_DOMAIN } from "@/lib/api/online-store";
import { useStoreWorkspace } from "./store-shell";
import { useBn } from "../locale";
const labels = {
  shipping: "Free shipping including remote fees",
  stackShipping: "Combine free shipping with one coupon",
  recovery: "Checkout reminder emails",
  alerts: "Back-in-stock emails",
  reviews: "Verified purchase reviews",
  referrals: "Track first orders from referral links",
  social: "Accept WhatsApp and Messenger order links",
  feed: "Public product feed",
  ga: "Google Analytics purchases",
  pixel: "Meta Pixel page views",
  capi: "Meta Conversions API purchases",
  test: "Test mode · record purchases locally and block ad network sends",
};
type Flag = keyof typeof labels;
type Settings = Record<Flag, boolean> & {
  couponIds: number[];
  segment: string;
  groupId: number | null;
  points: number;
  support: string;
  campaigns: string[];
};
type Model = {
  settings: Settings;
  requests: {
    id: number;
    kind: string;
    body: string;
    rating: number | null;
    invoice_number: string | null;
    subject_id: number;
    status: string;
  }[];
  groups: { id: number; name: string }[];
  coupons: {
    id: number;
    code: string;
    used_count: number;
    usage_limit: number | null;
    value: string;
    discount_type: string;
  }[];
  events: { destination: string; status: string; n: number }[];
};
const panel = "space-y-3 rounded-xl border bg-white p-5 text-sm text-slate-900 shadow-sm";
const input = "mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2";
export function StoreGrowth() {
  const {
    store: { id, businessId, subdomain, analyticsEnabled },
  } = useStoreWorkspace();
  const bn = useBn();
  const [model, set] = useState<Model>(),
    [draft, write] = useState<Settings>(),
    [tags, change] = useState(""),
    [busy, lock] = useState(false),
    [msg, say] = useState("");
  const base = "https://" + subdomain + "." + STOREFRONT_BASE_DOMAIN;
  useEffect(() => {
    let active = true;
    void growthRequest<Model>(businessId, id).then((r) => {
      if (!active) return;
      if (!r.ok || !r.data) return say(r.message);
      set(r.data);
      write(r.data.settings);
      change(r.data.settings.campaigns.join(", "));
    });
    return () => {
      active = false;
    };
  }, [businessId, id]);
  if (!draft || !model) return <p role="status">{msg || "Loading offers…"}</p>;
  const config = draft;
  function update(values: Partial<Settings>) {
    write({ ...config, ...values });
    say("");
  }
  function toggle(key: Flag) {
    return (
      <label key={key} className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={config[key]}
          onChange={(e) => update({ [key]: e.target.checked })}
        />
        {labels[key]}
      </label>
    );
  }
  const campaigns = [
    ...new Set(
      tags
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
  async function submit(action?: { id: number; status: string }) {
    lock(true);
    say("");
    try {
      const r = await growthRequest<Model>(
        businessId,
        id,
        action ? "POST" : "PUT",
        action ?? { ...config, campaigns },
      );
      if (!r.ok || !r.data) {
        say(r.message);
        return;
      }
      set(r.data);
      if (!action) {
        write(r.data.settings);
        change(r.data.settings.campaigns.join(", "));
      }
      say(action ? "Request updated." : "Offers saved.");
    } finally {
      lock(false);
    }
  }
  return (
    <div className="min-w-0 space-y-5">
      <div>
        <h2 className="text-xl font-semibold">{bn ? "অনলাইন অফার" : "Online offers"}</h2>
        <p className="text-sm">
          Changes apply to the live store when saved. Manage coupon values, schedules and usage limits in
          POS.
        </p>
      </div>
      <fieldset disabled={busy} className="grid min-w-0 gap-4 lg:grid-cols-2">
        <section className={panel}>
          <h3 className="font-semibold">Promotions</h3>
          <label className="block">
            Eligible shoppers
            <select
              className={input}
              value={draft.segment}
              onChange={(e) => update({ segment: e.target.value })}
            >
              <option value="all">Everyone including guests</option>
              <option value="returning">Returning paid shoppers</option>
              <option value="group">Customer group</option>
              <option value="loyal">Loyalty balance</option>
            </select>
          </label>
          {draft.segment === "group" && (
            <label className="block">
              POS group
              <select
                className={input}
                value={draft.groupId ?? ""}
                onChange={(e) => update({ groupId: Number(e.target.value) || null })}
              >
                <option value="">Select group</option>
                {model.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft.segment === "loyal" && (
            <label className="block">
              Minimum points
              <input
                className={input}
                type="number"
                min={1}
                value={draft.points}
                onChange={(e) => update({ points: Number(e.target.value) })}
              />
            </label>
          )}
          {toggle("shipping")}
          {toggle("stackShipping")}
          <h4 className="font-semibold">POS coupons · one per order</h4>
          {!model.coupons.length && <p>No coupons in this business.</p>}
          <div className="max-h-52 space-y-2 overflow-y-auto">
            {model.coupons.map((c) => (
              <label key={c.id} className="block">
                <input
                  type="checkbox"
                  checked={draft.couponIds.includes(c.id)}
                  onChange={(e) =>
                    update({
                      couponIds: e.target.checked
                        ? [...draft.couponIds, c.id]
                        : draft.couponIds.filter((i) => i !== c.id),
                    })
                  }
                />{" "}
                {c.code} · {c.value} {c.discount_type} · {c.used_count}/{c.usage_limit ?? "∞"} used
              </label>
            ))}
          </div>
        </section>
        <section className={panel}>
          <h3 className="font-semibold">Shopper accounts</h3>
          {toggle("reviews")}
          {toggle("referrals")}
          {toggle("alerts")}
          {toggle("recovery")}
          <p>
            Emails require shopper permission and a matching POS marketing opt-in. Send one reminder
            after an hour of inactivity, within 48 hours, at most weekly. Referral links count paid first
            orders without paying commissions.
          </p>
          <label className="block">
            Support link
            <input
              type="url"
              placeholder="https://wa.me/880…"
              className={input}
              value={draft.support}
              onChange={(e) => update({ support: e.target.value.trim() })}
            />
          </label>
          <p>Use wa.me with the full phone number or m.me with the page name.</p>
        </section>
        <section className={panel}>
          <h3 className="font-semibold">Campaign links</h3>
          <label className="block">
            Allowed campaign tags
            <input
              className={input}
              value={tags}
              placeholder="winter, new_collection"
              onChange={(e) => {
                change(e.target.value);
                say("");
              }}
            />
          </label>
          <p>
            Use lowercase letters, numbers, underscores and hyphens. Begin with a letter. Keep personal
            details out of tags.
          </p>
          {toggle("social")}
          {(draft.social ? ["whatsapp", "messenger"] : ["storefront"]).map((src) => (
            <p key={src} className="break-all font-mono text-xs">
              {base}/?utm_source={src}
              {campaigns[0] && "&utm_campaign=" + campaigns[0]}
            </p>
          ))}
          {toggle("feed")}
          {draft.feed && <p className="break-all">{base}/feed.xml</p>}
        </section>
        <section className={panel}>
          <h3 className="font-semibold">Measurement</h3>
          {!analyticsEnabled && (
            <p className="text-amber-800">
              Tracking is off. Enable store analytics for campaign tags and conversion reporting.
            </p>
          )}
          {toggle("ga")}
          {toggle("pixel")}
          {toggle("capi")}
          {toggle("test")}
          <details>
            <summary className="cursor-pointer underline">Preview sample events</summary>
            <p>
              {draft.ga ? "GA purchase · BDT 100.00 · demo-order " : ""}
              {draft.capi ? "Meta Purchase · BDT 100.00 · demo-order " : ""}
              {draft.pixel ? "Pixel PageView · catalog" : ""}
            </p>
            <p>Sample only. Live sends require server credentials, tracking and shopper permission.</p>
          </details>
          {model.events.map((e) => (
            <p key={e.destination + e.status}>
              {e.destination} · {e.status} · {e.n}
            </p>
          ))}
        </section>
      </fieldset>
      <div className="sticky bottom-2 z-10 flex flex-wrap items-center gap-4 rounded-xl border bg-white p-3 shadow">
        <button
          disabled={busy}
          className="rounded-lg bg-slate-900 px-4 py-2 text-sm text-white"
          onClick={() => void submit()}
        >
          {bn ? "অফার সংরক্ষণ" : "Save offers"}
        </button>
        <span role="status">{msg}</span>
      </div>
      <section className={panel}>
        <h3 className="font-semibold">Reviews and returns</h3>
        <p>
          Approved reviews appear on the product. Complete any refund and inventory changes separately in
          POS.
        </p>
        {!model.requests.length && <p>No requests yet.</p>}
        {model.requests.map((r) => (
          <article key={r.id} className="space-y-2 border-t py-3">
            <strong>
              {r.kind} · {r.invoice_number ?? "Product #" + r.subject_id}{" "}
              {r.rating && " · " + r.rating + "/5"}
            </strong>{" "}
            · {r.status}
            <p className="break-words">{r.body}</p>
            <div className="flex flex-wrap gap-3">
              {(r.kind === "return"
                ? ["reviewing", "approved", "rejected", "closed"]
                : ["approved", "rejected"]
              )
                .filter((a) => a !== r.status)
                .map((status) => (
                  <button
                    key={status}
                    className="rounded border px-3 py-1 capitalize"
                    disabled={busy}
                    onClick={() => void submit({ id: r.id, status })}
                  >
                    {status}
                  </button>
                ))}
            </div>
          </article>
        ))}
      </section>
    </div>
  );
}
