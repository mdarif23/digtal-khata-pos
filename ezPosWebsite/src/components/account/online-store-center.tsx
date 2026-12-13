"use client";
import { StoreActions, storeState, posLink } from "./store-actions";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";

import {
  createStorefront,
  fetchStoreWorkspace,
  fetchThemes,
  STOREFRONT_BASE_DOMAIN,
  type StoreIndexRow,
  type StoreAccess,
  type ThemeCatalogItem,
} from "@/lib/api/online-store";

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700",
  preview: "bg-amber-100 text-amber-800",
  published: "bg-emerald-100 text-emerald-800",
  suspended: "bg-red-100 text-red-800",
  archived: "bg-slate-200 text-slate-600",
};

export function OnlineStoreCenter() {
  const { businessId } = useActiveBusiness();
  return <BusinessStores key={businessId} />;
}
function BusinessStores() {
  const bn = useBn();
  const { businessId, business } = useActiveBusiness();
  const router = useRouter();
  const [stores, setStores] = useState<StoreIndexRow[] | null>(null);
  const [access, setAccess] = useState<StoreAccess>();
  const [themes, setThemes] = useState<ThemeCatalogItem[]>([]);
  const [message, setMessage] = useState<{
    tone: "info" | "warning";
    text: string;
  } | null>(null);
  const [themesLoaded, setThemesLoaded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [themeId, setThemeId] = useState("");
  const [subdomain, setSubdomain] = useState("");

  const load = useCallback(async () => {
    if (!businessId) return;
    setMessage(null);
    const [storesResult, themesResult] = await Promise.all([
      fetchStoreWorkspace(businessId),
      fetchThemes(),
    ]);
    if (storesResult.ok && storesResult.data) {
      setStores(storesResult.data.stores);
      setAccess(storesResult.data.access);
    } else {
      setMessage({ tone: "warning", text: bn?"স্টোরের তালিকা লোড করা যায়নি।":storesResult.message });
      setAccess(undefined);setStores([]);
    }
    setThemesLoaded(true);
    if (themesResult.ok && Array.isArray(themesResult.data)) {
      const themeData = themesResult.data;
      setThemes(themeData.filter((t) => !t.premium || storesResult.data?.access.premium));
      setThemeId(
        (current) =>
          current || themeData.find((t) => !t.premium || storesResult.data?.access.premium)?.id || "",
      );
    } else {
      setMessage({ tone: "warning", text: bn?"থিম লোড করা যায়নি।":themesResult.message });
    }
  }, [businessId,bn]);

  useEffect(() => {
    return scheduleLoad(() => load());
  }, [load]);

  async function handleCreate() {
    if (!businessId || !name.trim() || !themeId) return;
    setBusy(true);
    setMessage(null);
    const result = await createStorefront(businessId, {
      name: name.trim(),
      themeId,
      ...(subdomain.trim() ? { subdomain: subdomain.trim() } : {}),
    });
    setBusy(false);
    if (result.ok && result.data) {
      router.push(`/account/online-store/${result.data.id}`);
      return;
    }
    setMessage({ tone: "warning", text: bn?"স্টোর তৈরি হয়নি। নাম, সাবডোমেইন ও প্ল্যান যাচাই করুন।":result.message });
  }

  if (!businessId) {
    return (
      <p className="text-sm text-slate-500">
        {bn
          ? "অনলাইন স্টোর পরিচালনার জন্য ব্যবসা বেছে নিন।"
          : "Select a business to manage its online store."}
      </p>
    );
  }

  const num = (n: number) => n.toLocaleString(bn ? "bn-BD" : "en-GB");
  const canCreate =
    access?.manage && access.hosted && stores && (access.limit === null || stores.length < access.limit);
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap justify-between gap-2 text-sm font-semibold text-slate-700">
        <span>
          {business?.businessName} · #{businessId}
        </span>
        {access && stores && (
          <span>
            {bn ? "প্ল্যান ব্যবহার" : "Plan usage"} · {num(stores.length)} /{" "}
            {access.hosted ? (access.limit === null ? "∞" : num(access.limit)) : "0"}{" "}
            {bn ? "স্টোর" : "stores"}
          </span>
        )}
      </div>
      <div>
        <h1 className="text-xl font-semibold text-slate-900">{bn ? "অনলাইন স্টোর" : "Online store"}</h1>
      </div>

      {message ? <Alert tone={message.tone} title={message.text} role="status" /> : null}

      {stores === null ? (
        <p className="text-sm text-slate-500" role="status">
          {bn ? "স্টোর লোড হচ্ছে…" : "Loading your stores…"}
        </p>
      ) : stores.length > 0 ? (
        <ul className="space-y-3">
          {stores.map((store) => (
            <li
              key={store.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4"
            >
              <div className="flex gap-3 min-w-0">
                <div
                  aria-hidden="true"
                  className="mt-1 w-16 h-16 shrink-0 rounded-lg border p-1.5 bg-slate-50"
                >
                  <div
                    className="rounded h-7 text-white text-center font-bold"
                    style={{ backgroundColor: store.color || "#4338ca" }}
                  >
                    {store.name.slice(0, 1)}
                  </div>
                  <div className="grid grid-cols-3 gap-1 mt-1">
                    {[1, 2, 3].map((n) => (
                      <span key={n} className="rounded-sm bg-slate-200 h-4" />
                    ))}
                  </div>
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap gap-2 items-center">
                    <h2 className="font-semibold break-all">{store.name}</h2>
                    <span className={"rounded-full px-2 py-1 text-xs " + STATUS_STYLES[store.status]}>
                      {storeState(store.status, store.publishedVersionId, bn)}
                    </span>
                    {store.changed && (
                      <span className="text-xs text-amber-800">
                        {bn ? "অপ্রকাশিত পরিবর্তন" : "Unpublished changes"}
                      </span>
                    )}
                  </div>
                  <p className="text-sm break-all text-slate-600">
                    {store.subdomain}.{STOREFRONT_BASE_DOMAIN}
                  </p>
                  <p className="text-sm">
                    {num(store.purchasable)} {bn ? "কেনা যাবে" : "purchasable"} · {num(store.attention)}{" "}
                    {bn ? "যাচাই প্রয়োজন" : "checks need attention"}
                  </p>
                  <p className="text-xs text-slate-500">
                    {store.publishedAt
                      ? (bn ? "শেষ প্রকাশ " : "Last published ") +
                        new Date(store.publishedAt).toLocaleString(bn ? "bn-BD" : "en-GB")
                      : bn
                        ? "প্রকাশ করা হয়নি"
                        : "Never published"}
                  </p>
                </div>
              </div>
              {access && (
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-3 items-center text-sm">
                    <Link
                      href={"/account/online-store/" + store.id}
                      className="rounded-lg bg-slate-900 text-white px-4 py-2 font-medium"
                    >
                      {bn ? "পরিচালনা" : "Manage"}
                    </Link>
                    {access.orders && store.status === "published" && (
                      <a href={posLink(businessId, store.id, "/online-orders", "confirmation")}>
                        {bn ? "অনুমোদনের অপেক্ষায়" : "Pending confirmation"} →
                      </a>
                    )}
                  </div>
                  <StoreActions store={store} access={access} business={businessId} />
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {!access && stores && <Button onClick={() => void load()}>{bn ? "আবার চেষ্টা" : "Retry"}</Button>}
      {access?.manage && !canCreate && (
        <p>{bn ? "প্ল্যানে নতুন স্টোর যোগ করার সুযোগ নেই।" : "Your plan has no available store slots."}</p>
      )}
      {canCreate && (
        <section className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex flex-wrap gap-2 items-center justify-between">
            <h2 className="font-semibold text-slate-900">
              {stores && stores.length > 0
                ? mt(bn, "Create another store")
                : mt(bn, "Create your store")}
            </h2>
            {stores && stores.length > 0 ? null : (
              <span className="text-xs text-slate-500">
                {bn ? "বিনামূল্যে" : "Free"} <span className="font-medium">{STOREFRONT_BASE_DOMAIN}</span>{" "}
                {bn ? "সাবডোমেইন অন্তর্ভুক্ত" : "subdomain included"}
              </span>
            )}
          </div>

          {creating ? (
            <div className="mt-4 space-y-4">
              <div>
                <label htmlFor="store-name" className="block text-sm font-medium text-slate-700">
                  {bn ? "স্টোরের নাম" : "Store name"}
                </label>
                <input
                  id="store-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={100}
                  placeholder={bn ? "এবিসি ফ্যাশন" : "ABC Fashion"}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="store-subdomain" className="block text-sm font-medium text-slate-700">
                  {bn ? "সাবডোমেইন" : "Subdomain"}{" "}
                  <span className="font-normal text-slate-400">
                    {bn
                      ? "(ঐচ্ছিক, খালি রাখলে ব্যবসার নাম থেকে নেওয়া হবে)"
                      : "(optional — chosen from your business name if empty)"}
                  </span>
                </label>
                <div className="mt-1 flex flex-wrap items-center gap-2 [&_input]:min-w-0">
                  <input
                    id="store-subdomain"
                    value={subdomain}
                    onChange={(event) => setSubdomain(event.target.value.toLowerCase())}
                    maxLength={63}
                    placeholder="abc-fashion"
                    className="w-full max-w-xs rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                  <span className="text-sm text-slate-400">.{STOREFRONT_BASE_DOMAIN}</span>
                </div>
              </div>
              <div>
                <p className="text-sm font-medium text-slate-700">{bn ? "টেমপ্লেট" : "Template"}</p>
                {themes.length === 0 ? (
                  <p className="mt-1 text-sm text-slate-500">
                    {themesLoaded
                      ? bn
                        ? "কোনো টেমপ্লেট পাওয়া যায়নি।"
                        : "No templates available."
                      : bn
                        ? "টেমপ্লেট লোড হচ্ছে…"
                        : "Loading templates…"}
                  </p>
                ) : (
                  <ul className="mt-2 grid gap-3 sm:grid-cols-2">
                    {themes.map((theme) => (
                      <li key={theme.id}>
                        <button
                          type="button"
                          aria-pressed={themeId === theme.id}
                          onClick={() => setThemeId(theme.id)}
                          className={`w-full rounded-xl border p-4 text-left transition-colors ${
                            themeId === theme.id
                              ? "border-indigo-500 bg-indigo-50"
                              : "border-slate-200 hover:border-slate-300"
                          }`}
                        >
                          <span className="flex items-center gap-2 font-semibold text-slate-900">
                            {theme.name}
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-500">
                              {theme.category}
                            </span>
                            {theme.premium ? (
                              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-amber-800">
                                {bn ? "প্রিমিয়াম" : "Premium"}
                              </span>
                            ) : null}
                          </span>
                          <span className="mt-1 block text-sm text-slate-600">{theme.description}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex gap-2">
                <Button onClick={() => void handleCreate()} disabled={busy || !name.trim() || !themeId}>
                  {busy ? mt(bn, "Creating…") : mt(bn, "Create store")}
                </Button>
                <Button variant="ghost" onClick={() => setCreating(false)} disabled={busy}>
                  {bn ? "বাতিল" : "Cancel"}
                </Button>
              </div>
            </div>
          ) : (
            <Button className="mt-4" onClick={() => setCreating(true)}>
              {bn ? "স্টোর তৈরি করুন" : "Create store"}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
