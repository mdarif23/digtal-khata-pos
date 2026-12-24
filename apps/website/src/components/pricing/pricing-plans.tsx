"use client";
import { track } from "@/lib/events";
import { useState } from "react";
import Link from "next/link";
import {
  catalog,
  planDescription,
  supportLabel,
  fits,
  type displayPlans,
  flags,
  limits,
  remember,
  type Needs,
} from "@/lib/catalog";
import type { SubscriptionPlan as Plan } from "@/lib/validations/subscription-plan";
import { useBn } from "../locale";
import { useSignedIn } from "../providers/auth-provider";
import { shops } from "@/lib/directory";

export function PricingPlans({
  plans,
  preview = false,
}: {
  plans: ReturnType<typeof displayPlans>;
  preview?: boolean;
}) {
  const { intervals } = catalog(plans),
    [cycle, set] = useState(intervals[0]),
    bn = useBn(),
    signed = useSignedIn();
  const [needs, ask] = useState<Needs>();
  const visible = plans.filter((p) => p.interval === cycle);
  const matches = needs
    ? visible.filter((p) => p.currency === "BDT" && fits(p, needs))
    : [];
  const num = (n: number) => n.toLocaleString(bn ? "bn-BD" : "en-BD");
  const unknown = bn ? "উল্লেখ নেই" : "Unspecified";
  const rows: [string, (p: Plan) => string, string][] = [
    ...Object.entries(limits).map(([k, v]): [string, (p: Plan) => string, string] => [
      v[+bn],
      (p) => {
        if (p.limits == null) return unknown;
        const n = p.limits[k as keyof typeof limits];
        const f = p.features;
        const enabled: Record<string, boolean | undefined> = {
          maxStorefronts: f?.hostedStorefront,
          maxConnectedStores: f?.woocommerceIntegration || f?.storefrontApi,
          maxWebhookEndpoints: f?.advancedWebhooks,
          maxCustomDomains: f?.storefrontCustomDomains,
          maxMediaStorageMb: f?.mediaLibrary,
        };
        if (k in enabled && !enabled[k]) return bn ? "নেই" : "Unavailable";
        return n == null ? (bn ? "সীমাহীন" : "Unlimited") : num(n);
      },
      k,
    ]),
    ...Object.entries(flags).map(([k, v]): [string, (p: Plan) => string, string] => [
      v[+bn],
      (p) =>
        p.features?.[k]
          ? bn
            ? "আছে"
            : "Included"
          : bn
            ? "নেই"
            : "Unavailable",
      k,
    ]),
    [bn ? "সহায়তা" : "Support", (p) => p.supportLevel ? supportLabel(p.supportLevel, bn) : unknown, "support"],
  ];
  const period =
    cycle === "monthly" ? (bn ? "মাসিক" : "Monthly") : bn ? "বার্ষিক" : "Yearly";
  return (
    <div>
      <div className="tabs">
        {intervals.map((i) => (
          <button
            key={i}
            aria-pressed={cycle === i}
            onClick={() => {
              if (i !== cycle) track("billing_interval_changed");
              set(i);
            }}
          >
            {i === "monthly"
              ? bn
                ? "মাসিক"
                : "Monthly"
              : bn
                ? "বার্ষিক"
                : "Yearly"}
          </button>
        ))}
      </div>
      {!preview && (
        <details>
          <summary>{bn ? "উপযুক্ত প্ল্যান খুঁজুন" : "Find your plan"}</summary>
          <form
            className="mist panel"
            onSubmit={(e) => {
              e.preventDefault();
              const d = new FormData(e.currentTarget);
              ask({
                users: Number(d.get("users")),
                locations: Math.max(
                  d.get("shop") === "multi-branch" ? 2 : 1,
                  Number(d.get("locations")),
                ),
                products: Number(d.get("products")),
                online:
                  d.has("online") ||
                  ["online-business", "physical-and-online"].includes(
                    String(d.get("shop")),
                  ),
                required: d.getAll("advanced").map(String),
              });
            }}
            onChange={() => ask(undefined)}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <label>
                {bn ? "ব্যবসা" : "Business type"}
                <select
                  name="shop"
                  className="block border rounded-lg p-2 w-full"
                >
                  {Object.entries(shops).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v[+bn]}
                    </option>
                  ))}
                </select>
              </label>
              {["locations", "users", "products"].map((n, i) => (
                <label key={n}>
                  {Object.values(limits)[i][+bn]}
                  <input
                    className="block border rounded-lg p-2 w-full"
                    type="number"
                    name={n}
                    min="1"
                    defaultValue={1}
                    required
                  />
                </label>
              ))}
            </div>
            <div className="row my-5">
              <label>
                <input type="checkbox" name="online" />{" "}
                {bn ? "অনলাইন বিক্রয়" : "Online selling"}
              </label>
              {["advancedReports", "exports", "multiLocation"].map((k) => (
                <label key={k}>
                  <input type="checkbox" name="advanced" value={k} />{" "}
                  {flags[k as keyof typeof flags][+bn]}
                </label>
              ))}
            </div>
            <button className="action">
              {bn ? "প্ল্যান দেখুন" : "Check fit"}
            </button>
          </form>
          {needs && (
            <div role="status" className="my-4">
              {matches.length ? (
                <>
                  {bn
                    ? "সীমা ও নির্বাচিত সুবিধা মিলেছে"
                    : "Matches your quantities and required tools"}{" "}
                  · {matches.map((p) => p.name).join(", ")}
                </>
              ) : (
                <>
                  {bn
                    ? "এই মেয়াদে নিশ্চিত মিল নেই।"
                    : "No confirmed match for this interval."}{" "}
                  <Link prefetch={false} href="/contact-sales" className="jump">
                    {bn ? "সহায়তা" : "Contact sales"}
                  </Link>
                </>
              )}
            </div>
          )}
        </details>
      )}
      <div className="cards plans">
        {visible.slice(0, preview ? 3 : undefined).map((p) => (
          <article
            className={
              "panel flex flex-col " +
              (matches.includes(p) ? "ring-2 ring-indigo-600" : "")
            }
            key={p.id}
          >
            <div className="row">
              <h3>{p.name}</h3>
              {p.isPopular && (
                <span className="text-emerald-800">
                  {bn ? "জনপ্রিয়" : "Popular"}
                </span>
              )}
            </div>
            <p>
              {planDescription(p, bn) ||
                (p.features?.multiLocation
                  ? bn
                    ? "একাধিক শাখার জন্য"
                    : "For teams across locations"
                  : bn
                    ? "শাখা সীমা দেখুন"
                    : "Check location limits below")}
            </p>
            <div className="my-5">
              <strong className="text-3xl">{p.displayPrice}</strong> · {period}
              {p.displaySaving && (
                <p className="text-emerald-800">
                  {bn ? "বার্ষিক সাশ্রয়" : "Annual savings"} {p.displaySaving}
                </p>
              )}
            </div>
            <ul className="mb-6">
              {rows.slice(0, 3).map(([key, value]) => (
                <li key={key}>
                  {key} · {value(p)}
                </li>
              ))}
              {Object.entries(flags)
                .filter(([k]) => p.features?.[k])
                .map(([k, v]) => (
                  <li key={k}>✓ {v[+bn]}</li>
                ))}
              {p.supportLevel && (
                <li>
                  {bn ? "সহায়তা" : "Support"} · {supportLabel(p.supportLevel, bn)}
                </li>
              )}
            </ul>
            {p.currency !== "BDT" ? (
              <Link
                prefetch={false}
                className="action mt-auto"
                href="/contact-sales"
              >
                {bn ? "যোগাযোগ" : "Contact sales"}
              </Link>
            ) : (
              <Link
                prefetch={false}
                className="action mt-auto"
                onClick={() => {
                  remember(p);
                  track("plan_selected");
                }}
                href={signed ? "/dashboard" : "/sign-up"}
              >
                {bn ? "বেছে নিন" : "Choose"} {p.name}
              </Link>
            )}
          </article>
        ))}
      </div>
      {!preview && (
        <>
          <h2>{bn ? "প্ল্যান তুলনা" : "Compare plans"}</h2>
          <p>
            {bn
              ? "বিক্রয়, ক্রয়, ক্রেতা ও সাধারণ আর্থিক কাজের আলাদা সীমা তালিকায় নেই। প্রয়োজন হলে নিশ্চিত করুন।"
              : "The catalog does not specify separate allowances for checkout, purchasing, customer records or basic finance. Confirm any required workflow with sales."}
          </p>
          <div
            className="overflow-auto my-6"
            tabIndex={0}
            role="region"
            aria-label={period}
          >
            <table className="w-full text-left">
              <caption>{period}</caption>
              <thead>
                <tr>
                  <th>ezPos</th>
                  {visible.map((p) => (
                    <th key={p.id} className="min-w-36 p-3">
                      {p.name}
                      <br />
                      {p.displayPrice}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(([key, value, id]) => (
                  <tr className="border-t border-slate-200" key={id}>
                    <th
                      scope="row"
                      className="sticky left-0 bg-white py-3 min-w-32"
                    >
                      {key}
                    </th>
                    {visible.map((p) => (
                      <td className="p-3" key={p.id}>
                        {value(p)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
