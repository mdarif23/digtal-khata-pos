"use client";
import { useState } from "react";
import { CheckCircle2, Compass } from "lucide-react";
import type { ChannelAccess } from "@/lib/api/account";
import type { Integration, StorefrontKey } from "@/lib/api/integrations";
import { restriction } from "./mode-review";
import { useBn } from "../locale";

type Route = "stores" | "api" | "hosted" | "counter";
export function SetupGuide({
  access,
  stores,
  keys,
  disabled,
  start,
}: {
  access: ChannelAccess;
  stores: Integration[] | undefined;
  keys: StorefrontKey[] | undefined;
  disabled: boolean;
  start: (route: Exclude<Route, "counter">, create: boolean, selected?: number) => void;
}) {
  const bn = useBn(),
    t = (a: string, b: string) => (bn ? b : a);
  const [route, pick] = useState<Route>("stores");
  const [counter, keep] = useState(access.impact.mode !== "online_only");
  const [site, select] = useState("");
  const [show, expand] = useState(false);
  const online = route !== "counter";
  const mode = !online ? "physical_only" : counter ? "omnichannel" : "online_only";
  const matches = access.impact.mode === mode;
  const woo = stores?.filter((s) => s.platform === "woocommerce" && s.status !== "disconnected") ?? [];
  const active =
    keys?.filter(
      (k) =>
        !k.revokedAt &&
        !k.suspendedAt &&
        (!k.expiresAt || Date.parse(k.expiresAt) > Date.parse(access.verifiedAt)),
    ) ?? [];
  const choices =
    route === "stores"
      ? woo
      : route === "api"
        ? active.filter((k) => k.sandboxOnly)
        : access.impact.hosted;
  const chosen = choices.find((s) => String(s.id) === site) ?? choices[0];
  const shop = woo.find((s) => s.id === chosen?.id);
  const sandbox = active.find((k) => k.id === chosen?.id);
  const missing =
    route === "stores"
      ? access.manageWoo && !stores
      : route === "api"
        ? access.manageKeys && !keys
        : false;
  const reason = !matches
    ? access.blocked.mode
    : route === "stores"
      ? access.blocked.woo
      : route === "api"
        ? access.blocked.keys
        : route === "hosted"
          ? access.blocked.hosted
          : null;
  const steps: [boolean, string][] = [
    [
      matches,
      t("Business mode", "বিক্রির ধরন") +
        " · " +
        (!online
          ? t("Physical shop only", "শুধু দোকান")
          : counter
            ? t("Physical + online", "দোকান ও অনলাইন")
            : t("Online only", "শুধু অনলাইন")),
    ],
  ];
  if (route === "stores")
    steps.push(
      [!!shop, t("Choose a store and stock branch", "স্টোর ও স্টকের শাখা বাছুন")],
      [
        shop?.status === "connected",
        t("Connect with a dedicated read/write key", "আলাদা Read/Write কী দিয়ে যুক্ত করুন"),
      ],
      [
        shop?.status === "connected" && shop.deliveryVerified === true && !shop.lastProblem,
        t("Check signed delivery and sync activity", "স্বাক্ষরিত ডেলিভারি ও সিঙ্কের ইতিহাস যাচাই করুন"),
      ],
    );
  if (route === "api")
    steps.push(
      [!!sandbox, t("Create a sandbox key", "স্যান্ডবক্স কী নিন")],
      [!!sandbox?.lastUsedAt, t("Use the sandbox from your server", "সার্ভার থেকে স্যান্ডবক্স পরীক্ষা করুন")],
    );
  if (route === "hosted") steps.push([!!chosen, t("Create your storefront", "স্টোর তৈরি করুন")]);
  const done = steps.filter(([ok]) => ok).length;
  const create =
    !missing &&
    !reason &&
    !chosen &&
    ((route === "stores" && access.manageWoo) || (route === "api" && access.manageKeys));
  const field = "w-full rounded-lg border border-slate-300 p-2.5 bg-white text-base";
  return (
    <section className="rounded-2xl border border-indigo-200 bg-indigo-50 p-4">
      <button
        type="button"
        aria-expanded={show}
        aria-controls="guided-setup"
        onClick={() => expand(!show)}
        className="flex w-full items-center gap-3 text-left font-semibold text-indigo-950"
      >
        <Compass aria-hidden size={21} />
        {t("Guided setup", "ধাপে ধাপে সেটআপ")}
        <span className="ml-auto text-indigo-700">
          {show ? t("Hide", "লুকান") : t("Start", "শুরু করুন")}
        </span>
      </button>
      {show && (
        <div id="guided-setup" className="mt-4 grid gap-4 md:grid-cols-2">
          <div className="space-y-3">
            <label className="block font-medium">
              {t("1. Where will you sell?", "১. কোথায় বিক্রি করবেন?")}
              <select
                className={field}
                value={route}
                onChange={(e) => {
                  pick(e.target.value as Route);
                  select("");
                }}
              >
                <option value="stores">WooCommerce</option>
                <option value="api">{t("My own website · API", "নিজস্ব ওয়েবসাইট · API")}</option>
                <option value="hosted">{t("A new hosted store", "নতুন হোস্টেড স্টোর")}</option>
                <option value="counter">{t("At my counter only", "শুধু কাউন্টারে")}</option>
              </select>
            </label>
            {online && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={counter} onChange={(e) => keep(e.target.checked)} />
                {t("I also sell at a physical counter", "আমি দোকানের কাউন্টারেও বিক্রি করি")}
              </label>
            )}
            {online && choices.length > 0 && (
              <label className="block">
                {route === "api" ? t("Sandbox key", "স্যান্ডবক্স কী") : t("Store", "স্টোর")}
                <select className={field} value={chosen?.id} onChange={(e) => select(e.target.value)}>
                  {choices.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} · #{s.id}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <p>
              {t(
                "Your choices here are a preview. Review any mode change before confirming.",
                "এখানে শুধু পরামর্শ দেখানো হয়। বিক্রির ধরন বদলানোর আগে প্রভাব দেখে নিশ্চিত করুন।",
              )}
            </p>
          </div>
          <div className="space-y-3 rounded-xl bg-white p-4">
            <h3 className="font-semibold">
              {t("2. Setup checklist", "২. সেটআপ তালিকা")} · {done}/{steps.length}
            </h3>
            <ol className="space-y-2">
              {steps.map(([ok, text], i) => (
                <li key={i} className="flex gap-2">
                  {ok ? (
                    <CheckCircle2
                      className="shrink-0 text-emerald-700"
                      size={18}
                      aria-label={t("Done", "সম্পন্ন")}
                    />
                  ) : (
                    <span className="shrink-0 rounded-full bg-slate-100 w-5 h-5 leading-5 text-center">
                      {i + 1}
                    </span>
                  )}
                  {text}
                </li>
              ))}
            </ol>
            {missing ? (
              <p role="alert">
                {t(
                  "Records unavailable. Refresh before creating anything.",
                  "তথ্য পাওয়া যায়নি। কিছু তৈরির আগে রিফ্রেশ করুন।",
                )}
              </p>
            ) : reason ? (
              <p className="text-amber-900">{restriction(reason, bn)}</p>
            ) : null}
            {online && done === steps.length && (
              <p>
                {route === "api"
                  ? t(
                      "Verify a test order and retry before issuing live access.",
                      "লাইভ কী নেওয়ার আগে একটি টেস্ট অর্ডার ও পুনরায় চেষ্টা যাচাই করুন।",
                    )
                  : t(
                      "Review checkout and availability before taking orders.",
                      "অর্ডারের আগে চেকআউট ও মজুত যাচাই করুন।",
                    )}
              </p>
            )}
            {!matches ? (
              <a className="block font-semibold text-indigo-700 underline" href="#business-mode">
                {t("Review business mode", "বিক্রির ধরন যাচাই করুন")}
              </a>
            ) : (
              route !== "counter" && (
                <button
                  disabled={disabled || missing}
                  className="rounded-lg bg-indigo-700 px-3 py-2 text-white disabled:opacity-50"
                  onClick={() => start(route, create, chosen?.id)}
                >
                  {create
                    ? route === "api"
                      ? t("Set up sandbox", "স্যান্ডবক্স সেটআপ")
                      : t("Enter store details", "স্টোরের তথ্য দিন")
                    : t("Review setup", "সেটআপ দেখুন")}
                </button>
              )
            )}
          </div>
        </div>
      )}
    </section>
  );
}
