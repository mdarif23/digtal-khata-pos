"use client";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { TenantConfig, StorefrontProduct } from "@/lib/backend";
import type { ShopperOrder } from "@/lib/shopper-client";
import { useShopper } from "./shopper-context";
import { useCart, type CartItem } from "./cart-context";
type Settings = TenantConfig["growth"];
export type Address = {
  city: string;
  area: string;
  address: string;
  thana: string;
  division: string;
  landmark: string;
};
type Member = {
  addresses: Address[];
  wishlist: number[];
  alerts: number[];
  points: number;
  marketing: boolean;
  recovery: boolean;
  referral?: string;
  requests: { kind: string; subject_id: number; status: string }[];
};
const ctx = createContext<{
  bn: boolean;
  live: boolean;
  store: number;
  settings?: Settings;
  member?: Member;
  send: (action: string, data?: object) => Promise<void>;
  source?: string;
  campaign?: string;
  referral?: string;
  consent: boolean;
}>({ store: 0, bn: false, live: false, send: async () => {}, consent: false });
export const useExperience = () => useContext(ctx);
async function request<T>(token: string | null, action: string, data: object = {}): Promise<T> {
  const r = await fetch("/api/member", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({ ...data, action }),
  });
  const json = await r.json();
  if (!r.ok) throw Error(json.message || "Please try again.");
  return json.data;
}
export function Experience({
  store,
  settings,
  live,
  tracking,
  children,
}: {
  store: number;
  settings?: Settings;
  live: boolean;
  tracking: boolean;
  children: React.ReactNode;
}) {
  const { token } = useShopper();
  const path = usePathname();
  const [bn, setBn] = useState(false),
    [data, save] = useState<{ token: string; value: Member }>(),
    [message, say] = useState("");
  const [consent, allow] = useState<boolean | null>(null);
  const [params, assign] = useState<{ source?: string; campaign?: string; referral?: string }>({});
  const send = useCallback(
    async (action: string, payload?: object) => {
      if (!token || !live) return;
      try {
        const value = await request<Member>(token, action, payload);
        save({ token, value });
        if (!["profile", "checkout"].includes(action))
          say(action === "review" ? "Submitted for moderation." : "Saved.");
      } catch (e) {
        say(e instanceof Error ? e.message : "Try again later.");
      }
    },
    [token, live],
  );
  useEffect(() => {
    void send("profile");
  }, [send,path==="/account"]);
  useEffect(() => {
    const language = (e: Event) => setBn((e as CustomEvent).detail);
    window.addEventListener("shop-language", language);
    try {
      setBn(sessionStorage.getItem("store-language-" + store) === "bn");
    } catch {}
    return () => window.removeEventListener("shop-language", language);
  }, [store]);
  useEffect(()=>{document.documentElement.lang=bn?"bn":"en"},[bn]);
  useEffect(() => {
    if (!live) return;
    const q = new URLSearchParams(location.search);
    const read = (key: string) => {
      const val = q.get(key);
      if (val) return val;
      try {
        return sessionStorage.getItem("store-" + store + "-" + key);
      } catch {
        return null;
      }
    };
    const source = read("utm_source"),
      campaign = read("utm_campaign"),
      referral = read("ref");
    const tags = {
      ...(settings?.social && source && ["messenger", "whatsapp"].includes(source) ? { source } : {}),
      ...(tracking && campaign && /^[a-z][a-z0-9_-]{0,49}$/.test(campaign) ? { campaign } : {}),
      ...(referral &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(referral)
        ? { referral }
        : {}),
    };
    assign(tags);
    try {
      for (const [k, v] of Object.entries({
        utm_source: tags.source,
        utm_campaign: tags.campaign,
        ref: tags.referral,
      })) {
        if (v) sessionStorage.setItem("store-" + store + "-" + k, v);
        else sessionStorage.removeItem("store-" + store + "-" + k);
      }
    } catch {}
  }, [store, live, path, tracking, settings?.social]);
  useEffect(() => {
    if (
      !live ||
      !tracking ||
      !consent ||
      !settings?.pixel ||
      !/^\d+$/.test(settings.pixel) ||
      !/^\/(products(\/\d+)?)?$/.test(path)
    )
      return;
    const pixel = new Image();
    pixel.referrerPolicy = "no-referrer";
    pixel.src = "https://www.facebook.com/tr?id=" + settings.pixel + "&ev=PageView&noscript=1";
  }, [consent, path, settings?.pixel, live, tracking]);
  return (
    <ctx.Provider
      value={{
        store,
        bn,
        settings,
        live,
        member: token && token === data?.token ? data.value : undefined,
        send,
        ...params,
        consent: !!consent && tracking,
      }}
    >
      {live && tracking && settings?.ads && (
        <div className="p-2 text-center text-sm">
          Optional advertising measurement · বিজ্ঞাপন পরিমাপ{" "}
          {consent === null ? (
            <>
              <button className="underline" onClick={() => allow(true)}>
                Allow / অনুমতি দিন
              </button>{" "}
              ·{" "}
              <button className="underline" onClick={() => allow(false)}>
                Decline / না
              </button>
            </>
          ) : (
            <button className="underline" onClick={() => allow(!consent)}>
              {consent ? "Withdraw permission" : "Allow measurement"}
            </button>
          )}
        </div>
      )}
      {message && (
        <div role="status" className="sticky top-0 z-20 bg-slate-900 p-3 text-center text-white">
          {message}{" "}
          <button onClick={() => say("")} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      {children}
    </ctx.Provider>
  );
}
export function ProductActions({ product: p }: { product: StorefrontProduct }) {
  const { settings, member, send, store, live, bn } = useExperience();
  const [reviews, set] = useState<{ body: string; rating: number }[]>([]);
  const [recent, list] = useState<{ id: number; name: string }[]>([]);
  useEffect(() => {
    if (!live) return;
    let active = true;
    if (settings?.reviews)
      void request<{ reviews: typeof reviews }>(null, "public", { subject: p.id })
        .then((r) => {
          if (active) set(r.reviews);
        })
        .catch(() => {});
    try {
      const k = "recent-" + store,
        prior = JSON.parse(localStorage.getItem(k) ?? "[]")
          .filter((i: { id: number }) => i.id !== p.id)
          .slice(0, 5);
      list(prior);
      localStorage.setItem(k, JSON.stringify([{ id: p.id, name: p.name }, ...prior]));
    } catch {}
    return () => {
      active = false;
    };
  }, [store, p.id, p.name, settings?.reviews, live]);
  if (!live) return null;
  const wish = member?.wishlist.includes(p.id),
    alert = member?.alerts.includes(p.id);
  return (
    <section className="col-span-full space-y-3 break-words text-sm">
      {member ? (
        <div className="flex flex-wrap gap-3">
          <button
            className="sf-btn-outline"
            onClick={() => void send("wish", { subject: p.id, enabled: !wish })}
          >
            {wish ? "♥ Saved" : bn ? "পছন্দের তালিকায় রাখুন" : "♡ Save to wishlist"}
          </button>
          {settings?.alerts && (alert || !p.variants.some((v) => v.availability > 0)) && (
            <button
              disabled={!member.marketing && !alert}
              className="underline"
              onClick={() => void send("alert", { subject: p.id, enabled: !alert })}
            >
              {alert
                ? "Cancel alert"
                : member.marketing
                  ? "Email me when back in stock"
                  : "Stock emails require marketing consent"}
            </button>
          )}
        </div>
      ) : null}
      {settings?.reviews && (
        <>
          <h2 className="font-semibold">{bn ? "ক্রেতার মতামত" : "Verified purchase reviews"}</h2>
          {reviews.map((r, i) => (
            <p key={i} className="break-all">
              {r.rating}/5 · {r.body}
            </p>
          ))}
          {member && (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const d = new FormData(e.currentTarget);
                void send("review", {
                  subject: p.id,
                  rating: Number(d.get("rating")),
                  body: d.get("body"),
                });
              }}
            >
              <select name="rating" aria-label="Rating">
                {[5, 4, 3, 2, 1].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
              <input
                name="body"
                className="sf-input"
                required
                minLength={3}
                maxLength={600}
                placeholder="Review a delivered purchase"
              />
              <button className="underline">Send for review</button>
            </form>
          )}
        </>
      )}
      {!!recent.length && (
        <div className="flex flex-wrap gap-3">
          <strong>{bn ? "সম্প্রতি দেখেছেন" : "Recently viewed"}</strong>
          {recent.map((i) => (
            <Link key={i.id} className="underline" href={"/products/" + i.id}>
              {i.name}
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
export function AccountTools() {
  const { member: m, settings, send } = useExperience();
  if (!m) return null;
  return (
    <section className="space-y-3 rounded-lg border p-4 text-sm">
      <p>POS loyalty balance · {m.points} points</p>
      <h2 className="font-semibold">Wishlist</h2>
      <div className="flex flex-wrap gap-3">
        {m.wishlist.map((id) => (
          <Link className="underline" key={id} href={"/products/" + id}>
            Product #{id}
          </Link>
        ))}
      </div>
      {m.alerts.map((id) => (
        <button
          key={id}
          className="underline"
          onClick={() => void send("alert", { subject: id, enabled: false })}
        >
          Stop stock alert #{id}
        </button>
      ))}
      <h2 className="font-semibold">Saved addresses · Add at checkout</h2>
      {m.addresses.map((a, i) => (
        <p key={i}>
          {a.address}, {a.city}{" "}
          <button
            className="underline"
            onClick={() => void send("addresses", { addresses: m.addresses.filter((_, n) => n !== i) })}
          >
            Remove
          </button>
        </p>
      ))}
      {(settings?.recovery || m.recovery) && (
        <label>
          <input
            type="checkbox"
            checked={m.recovery}
            disabled={!m.marketing && !m.recovery}
            onChange={(e) => void send("recovery", { enabled: e.target.checked })}
          />{" "}
          Email checkout reminders after one hour, at most weekly. Requires existing POS marketing
          consent.
        </label>
      )}
      {m.referral && (
        <p className="break-all">
          Referral link · {location.origin}/?ref={m.referral}
        </p>
      )}
      {m.requests.map((r) => (
        <p key={r.kind + r.subject_id}>
          {r.kind} #{r.subject_id} · {r.status}
        </p>
      ))}
    </section>
  );
}
export function OrderTools({ order }: { order: ShopperOrder }) {
  const { token } = useShopper();
  const { send } = useExperience();
  const { items, addItem } = useCart();
  const [msg, say] = useState(""),
    [busy, lock] = useState(false);
  return (
    <div className="flex w-full flex-wrap items-center gap-3">
      <span>{order.fulfillmentStatus?.replaceAll("_", " ")}</span>
      <button
        disabled={busy}
        className="underline"
        onClick={async () => {
          lock(true);
          try {
            const r = await request<{ items: CartItem[] }>(token, "reorder", { subject: order.id });
            if (r.items.some((v) => items.some((i) => i.variantId === v.variantId)))
              throw Error("Review existing items in the cart first.");
            r.items.forEach(addItem);
            say("Added at current prices.");
          } catch (e) {
            say(e instanceof Error ? e.message : "Unavailable");
          } finally {
            lock(false);
          }
        }}
      >
        Reorder
      </button>
      {["delivered", "picked_up"].includes(order.fulfillmentStatus ?? "") &&
        order.status === "completed" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send("return", {
                subject: order.id,
                body: new FormData(e.currentTarget).get("reason"),
              });
            }}
          >
            <input
              required
              className="sf-input"
              name="reason"
              minLength={3}
              maxLength={600}
              placeholder="Items and reason"
            />
            <button className="underline">Request return</button>
          </form>
        )}
      <span role="status">{msg}</span>
    </div>
  );
}
export function Localized({ en, bangla }: { en: string; bangla: string }) {
  return useExperience().bn ? bangla : en;
}
