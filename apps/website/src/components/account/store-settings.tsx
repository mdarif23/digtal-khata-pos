"use client";
import {OrderPolicy,type Branch,type CodPolicy} from "./store-order-policy";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import { useRouter, useParams } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import {
  archiveStorefront,
  changeSubdomain,
  checkSubdomainAvailability,
  fetchPaymentMethods,
  fetchStorefront,
  fetchStorefrontVersions,
  fetchZones,
  createZone,
  deleteZone,
  restoreStorefrontVersion,
  updatePaymentMethods,
  updateStorefront,
  STOREFRONT_BASE_DOMAIN,
  type DeliveryZone,
  type PaymentMethodRow,
  type StorefrontDetail,
  type StorefrontVersion,
} from "@/lib/api/online-store";
import { looksLikeSubdomain } from "@/lib/online-store-helpers";

export function StoreSettings() {
  const bn = useBn();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const storeId = Number(params?.id);
  const { businessId } = useActiveBusiness();
  const [store, setStore] = useState<StorefrontDetail | null>(null);
  const [versions, setVersions] = useState<StorefrontVersion[]>([]);
  const [message, setMessage] = useState<{
    tone: "info" | "warning";
    text: string;
    role?: "alert";
  } | null>(null);
  const [busy, setBusy] = useState(false);

  // Subdomain
  const [subdomain, setSubdomain] = useState("");
  const [availability, setAvailability] = useState<string | null>(null);

  // SEO + contact
  const [seoTitle, setSeoTitle] = useState("");
  const [seoDescription, setSeoDescription] = useState("");
  const [pickup,setPickup] = useState(false);
  const [refundDeliveryOnFullReturn, setDeferredRefund] = useState(false);
  const [shopperAccountsEnabled, setShopperAccountsEnabled] = useState(false);

  const ready = businessId && Number.isInteger(storeId) && storeId > 0;

  const load = useCallback(async () => {
    if (!ready) return;
    const result = await fetchStorefront(businessId!, storeId);
    if (result.ok && result.data) {
      setStore(result.data);
      setSubdomain(result.data.subdomain);
      setSeoTitle(result.data.seo?.title ?? "");
      setSeoDescription(result.data.seo?.description ?? "");
      setPickup(result.data.storePickupEnabled);
      setDeferredRefund(result.data.refundDeliveryOnFullReturn === true);
      setShopperAccountsEnabled(result.data.shopperAccountsEnabled === true);
    } else {
      setMessage({ tone: "warning", text: result.message, role: "alert" });
    }
    const versionsResult = await fetchStorefrontVersions(businessId!, storeId);
    if (versionsResult.ok && versionsResult.data)
      setVersions(versionsResult.data);
  }, [businessId, storeId, ready]);

  useEffect(() => {
    return scheduleLoad(() => load());
  }, [load]);

  useEffect(()=>{
    const target=window.location.hash;
    if(store && (target==="#payments"||target==="#delivery")) document.getElementById(target.slice(1))?.scrollIntoView();
  },[store]);  if (!store) {
    return message ? (
      <Alert
        tone={message.tone}
        title={message.text}
        role={message.role ?? "status"}
      />
    ) : (
      <p className="text-sm text-slate-500" role="status">
        {bn ? "সেটিংস লোড হচ্ছে…" : "Loading settings…"}
      </p>
    );
  }



  async function checkAvailability() {
    if (!businessId || !looksLikeSubdomain(subdomain)) {
      setAvailability("Use 3-63 lowercase letters, numbers or hyphens.");
      return;
    }
    const result = await checkSubdomainAvailability(businessId, subdomain);
    if (result.ok && result.data) {
      setAvailability(
        result.data.available
          ? mt(bn, "Available!")
          : (result.data.error ?? "Already taken."),
      );
    } else {
      setAvailability(result.message);
    }
  }

  async function saveSubdomain() {
    if (!businessId) return;
    setBusy(true);
    const result = await changeSubdomain(businessId, storeId, subdomain);
    setBusy(false);
    setMessage({
      tone: result.ok ? "info" : "warning",
      text: result.ok
        ? `Subdomain updated: ${result.data?.subdomain}.${STOREFRONT_BASE_DOMAIN}`
        : result.message,
      role: result.ok ? undefined : "alert",
    });
    await load();
  }

  async function saveSeoAndFlags() {
    if (!businessId) return;
    setBusy(true);
    const result = await updateStorefront(businessId, storeId, {
      seo: {
        title: seoTitle || undefined,
        description: seoDescription || undefined,
      },
      storePickupEnabled:pickup,
      refundDeliveryOnFullReturn,
      shopperAccountsEnabled,
    });
    setBusy(false);
    setMessage({
      tone: result.ok ? "info" : "warning",
      text: result.ok ? mt(bn, "Store settings saved.") : result.message,
      role: result.ok ? undefined : "alert",
    });
    await load();
  }

  async function archive() {
    if (!businessId) return;
    if (
      !window.confirm(
        bn
          ? "স্টোরটি আর্কাইভ করবেন? স্টোর অফলাইন হবে, তথ্য সংরক্ষিত থাকবে।"
          : "Archive this store? It goes offline but your data is kept.",
      )
    )
      return;
    setBusy(true);
    const result = await archiveStorefront(businessId, storeId);
    setBusy(false);
    if (result.ok) {
      router.push("/account/online-store");
      return;
    }
    setMessage({ tone: "warning", text: result.message, role: "alert" });
  }

  return (
    <div className="space-y-8">
      {message ? (
        <Alert
          tone={message.tone}
          title={message.text}
          role={message.role ?? "status"}
        />
      ) : null}

      <SubdomainSection
        current={store.subdomain}
        subdomain={subdomain}
        setSubdomain={setSubdomain}
        availability={availability}
        checkAvailability={() => void checkAvailability()}
        save={() => void saveSubdomain()}
        busy={busy}
        unchanged={subdomain === store.subdomain}
      />

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="font-semibold text-slate-900">
          {bn ? "স্টোরের SEO" : "Store SEO"}
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          {bn
            ? "স্টোরের পৃষ্ঠার ডিফল্ট সেটিংস। প্রতিটি পণ্য ও পৃষ্ঠার জন্য আলাদা করে বদলানো যায়।"
            : "Defaults for your storefront pages (individual products and pages can override these)."}
        </p>
        <div className="mt-3 grid gap-3">
          <div>
            <label
              htmlFor="seo-title"
              className="block text-sm font-medium text-slate-700"
            >
              {bn ? "স্টোরের শিরোনাম" : "Store title"}
            </label>
            <input
              id="seo-title"
              value={seoTitle}
              onChange={(event) => setSeoTitle(event.target.value)}
              maxLength={200}
              placeholder={`${store.name} — online store`}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="seo-desc"
              className="block text-sm font-medium text-slate-700"
            >
              {bn ? "স্টোরের বিবরণ" : "Store description"}
            </label>
            <textarea
              id="seo-desc"
              value={seoDescription}
              onChange={(event) => setSeoDescription(event.target.value)}
              maxLength={300}
              rows={2}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>
          <label className="block space-y-1 text-sm text-slate-700">
            <span className="font-medium">{bn ? "ডেলিভারি ফি ফেরত" : "Delivery refunds"}</span>
            <select className="w-full rounded-lg border p-2" value={refundDeliveryOnFullReturn ? "full" : "share"}
              onChange={e => setDeferredRefund(e.target.value === "full")}>
              <option value="share">{bn ? "প্রতিটি ফেরতে আনুপাতিক অংশ" : "Proportional share with each return"}</option>
              <option value="full">{bn ? "সব পণ্য ফেরতের পর সম্পূর্ণ ফি" : "Full delivery fee when all items are returned"}</option>
            </select>
            <span className="block text-xs">{bn ? "শুধু নতুন অনলাইন অর্ডারের জন্য।" : "Applies to new online orders only."}</span>
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={shopperAccountsEnabled}
              onChange={(event) =>
                setShopperAccountsEnabled(event.target.checked)
              }
            />
            {bn
              ? "ক্রেতাদের অ্যাকাউন্ট তৈরি ও অর্ডারের ইতিহাস দেখার অনুমতি দিন"
              : "Allow customers to create accounts and see their order history"}
          </label>
          <label className="flex gap-2 text-sm">
            <input type="checkbox" checked={pickup} onChange={e=>setPickup(e.target.checked)} />
            {bn?"ডিফল্ট দোকান থেকে সংগ্রহের সুবিধা দিন":"Offer pickup at configured branches. Enable cash at pickup below too."}
          </label>
          <div>
            <Button onClick={() => void saveSeoAndFlags()} disabled={busy}>
              {bn ? "স্টোরের সেটিংস সংরক্ষণ করুন" : "Save store settings"}
            </Button>
          </div>
        </div>
      </section>

      <div id="payments"><PaymentMethodsSection branches={store.readiness?.branches} key={storeId} storeId={storeId} branch={store.readiness?.pickupBranch??undefined} />

      </div><div id="delivery"><DeliveryZonesSection branches={store.readiness?.branches} storeId={storeId} /></div>

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="font-semibold text-slate-900">
          {bn ? "প্রকাশিত সংস্করণ" : "Published versions"}
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          {bn
            ? "প্রতিবার প্রকাশে একটি কপি সংরক্ষিত হয়। পুরোনো কপি ফিরিয়ে আনলে তা নতুন সংস্করণ হিসেবে প্রকাশিত হয়।"
            : "Every publish creates a snapshot. Restoring republishes an old snapshot as a new version — history is never lost."}
        </p>
        <p className="text-sm text-amber-800">{bn?"থিম, নকশা, মেনু, পেজ, যোগাযোগ ও এসইও পুনঃপ্রকাশ হবে। খসড়া, স্টক ও অর্ডার বদলাবে না।":"Restore republishes theme, design, menus, saved pages, contact and SEO as a new version. Older snapshots without pages retain the current page set. Draft edits, stock, prices and orders stay unchanged."}</p>
        {versions.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">
            {bn ? "কোনো প্রকাশিত সংস্করণ নেই।" : "No published versions yet."}
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {versions.map((version) => (
              <li
                key={version.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-sm"
              >
                <span>
                  <span className="font-semibold text-slate-900">
                    v{version.versionNumber}
                  </span>
                  {version.versionNumber === store.publishedVersionNumber ? (
                    <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                      {bn ? "প্রকাশিত" : "live"}
                    </span>
                  ) : null}
                  <span className="ml-2 text-slate-500">
                    {new Date(version.publishedAt).toLocaleString()}
                  </span>
                </span>
                {version.versionNumber ===
                store.publishedVersionNumber ? null : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (!businessId) return;
                      setBusy(true);
                      void (async () => {
                        const result = await restoreStorefrontVersion(
                          businessId,
                          storeId,
                          version.id,
                        );
                        setBusy(false);
                        setMessage({
                          tone: result.ok ? "info" : "warning",
                          text: result.message,
                          role: result.ok ? undefined : "alert",
                        });
                        await load();
                      })();
                    }}
                  >
                    {bn ? "ফিরিয়ে আনুন" : "Restore"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-red-200 bg-red-50/50 p-5">
        <h2 className="font-semibold text-red-900">
          {bn ? "সতর্কতা" : "Danger zone"}
        </h2>
        <p className="mt-1 text-sm text-red-800">
          {bn
            ? "আর্কাইভ করলে স্টোর সঙ্গে সঙ্গে অফলাইন হবে। পণ্য, অর্ডার ও সেটিংস সংরক্ষিত থাকবে। সহায়তা টিম সেগুলো ফিরিয়ে দিতে পারবে।"
            : "Archiving takes the store offline immediately. Your products, orders and settings are kept and can be restored by support."}
        </p>
        <Button
          variant="outline"
          className="mt-3"
          onClick={() => void archive()}
          disabled={busy}
        >
          {bn ? "স্টোর আর্কাইভ করুন" : "Archive this store"}
        </Button>
      </section>
    </div>
  );
}

function SubdomainSection({
  current,
  subdomain,
  setSubdomain,
  availability,
  checkAvailability,
  save,
  busy,
  unchanged,
}: {
  current: string;
  subdomain: string;
  setSubdomain: (value: string) => void;
  availability: string | null;
  checkAvailability: () => void;
  save: () => void;
  busy: boolean;
  unchanged: boolean;
}) {
  const bn = useBn();
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5">
      <h2 className="font-semibold text-slate-900">
        {bn ? "স্টোরের ঠিকানা" : "Store address"}
      </h2>
      <p className="mt-1 text-sm text-slate-600">
        {bn
          ? "আপনার বিনামূল্যের ezPos সাবডোমেইন। নিজের ডোমেইন পরিচালনা করুন ডোমেইন ট্যাবে।"
          : "Your free ezPos subdomain. Custom domains are managed under the Domains tab."}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          value={subdomain}
          onChange={(event) =>
            setSubdomain(event.target.value.toLowerCase().trim())
          }
          aria-label={bn ? "সাবডোমেইন" : "Subdomain"}
          className="w-56 rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        <span className="text-sm text-slate-400">
          .{STOREFRONT_BASE_DOMAIN}
        </span>
        <Button
          size="sm"
          variant="outline"
          onClick={checkAvailability}
          disabled={busy || unchanged}
        >
          {bn ? "যাচাই করুন" : "Check"}
        </Button>
        <Button
          size="sm"
          onClick={save}
          disabled={busy || unchanged || !looksLikeSubdomain(subdomain)}
        >
          {bn ? "ঠিকানা সংরক্ষণ করুন" : "Save address"}
        </Button>
      </div>
      {availability ? (
        <p className="mt-2 text-sm text-slate-600">{availability}</p>
      ) : null}
      {!unchanged ? (
        <p className="mt-1 text-xs text-slate-500">
          {bn ? "বর্তমান" : "Current:"} {current}.{STOREFRONT_BASE_DOMAIN}
        </p>
      ) : null}
    </section>
  );
}

function PaymentMethodsSection({ storeId,branch,branches }: {branches?:Branch[]; storeId: number;branch?:string }) {
  const bn = useBn();
  const { businessId } = useActiveBusiness();
  const [methods, setMethods] = useState<PaymentMethodRow[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!businessId) return;
    void (async () => {
      const result = await fetchPaymentMethods(businessId, storeId);
      if (result.ok && result.data) setMethods(result.data);
      else setMessage(result.message);
    })();
  }, [businessId, storeId]);

  async function save(
    updates: Array<{ method: "cod" | "sslcommerz"; enabled: boolean;cashAtPickup?:boolean } & Partial<CodPolicy>>,
  ) {
    if (!businessId) return;
    setBusy(true);
    const result = await updatePaymentMethods(businessId, storeId, updates);
    setBusy(false);
    setMessage(result.ok ? null : result.message);
    if (result.ok) {
      const refreshed = await fetchPaymentMethods(businessId, storeId);
      if (refreshed.ok && refreshed.data) setMethods(refreshed.data);
      setMessage(bn?"সংরক্ষিত হয়েছে":"Payment and order settings saved.");
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5">
      <h2 className="font-semibold text-slate-900">
        {bn ? "চেকআউটে পেমেন্টের মাধ্যম" : "Payment methods at checkout"}
      </h2>
      <p className="mt-1 text-sm text-slate-600">
        {bn
          ? "ক্রেতারা কীভাবে পরিশোধ করবেন বেছে নিন। অনলাইন পেমেন্ট সার্ভারে যাচাইয়ের পরই অর্ডার পরিশোধিত দেখাবে।"
          : "Choose how shoppers pay. Online payments are verified server-side — orders are never marked paid without a trusted confirmation."}
      </p>
      {methods === null ? (
        <p className="mt-3 text-sm text-slate-500" role="status">
          {bn ? "লোড হচ্ছে…" : "Loading…"}
        </p>
      ) : (
        <div className="mt-3 space-y-2">
          <OrderPolicy branches={branches} method={methods.find(m=>m.method==="cod")} branch={branch} busy={busy} save={async policy=>{
            await save([{method:"cod",enabled:methods.length===0||methods.some(m=>m.method==="cod" && m.enabled),...policy}]);
          }}/>
          {methods.length===0 && <p className="text-xs">{bn?"ডিফল্ট পদ্ধতি ক্যাশ অন ডেলিভারি":"Cash on delivery is the default until you save a payment preference."}</p>}
          <label className="flex gap-2 text-sm">
            <input type="checkbox" disabled={busy || (!!methods.length && !methods.some(m=>m.method==="cod"&&m.enabled))}
              checked={methods.some(m=>m.method==="cod" && m.enabled && m.config.cashAtPickup===true)}
              onChange={e=>void save([{method:"cod",enabled:true,cashAtPickup:e.target.checked}])}/>
            {bn?"সংগ্রহের সময় নগদ গ্রহণ করুন":"Accept cash at pickup (requires cash on delivery)"}
          </label>
          {(["cod", "sslcommerz"] as const).map((method) => {
            const row = methods.find((m) => m.method === method);
            const enabled = row?.enabled ?? (methods.length===0 && method==="cod");
            return (
              <label
                key={method}
                className="flex items-center gap-2 rounded-lg border border-slate-200 p-3 text-sm"
              >
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy}
                  onChange={(event) => {
                    const next = (["cod", "sslcommerz"] as const).map((m) => ({
                      method: m,
                      enabled:
                        m === method
                          ? event.target.checked
                          : (methods.find((x) => x.method === m)?.enabled ??
                            (methods.length===0 && m==="cod")),
                    }));
                    void save(next);
                  }}
                />
                <span>
                  {method === "cod"
                    ? mt(bn, "Cash on delivery")
                    : mt(bn, "Online payment (SSLCommerz)")}

                </span>
              </label>
            );
          })}
          {message ? <p className="text-sm text-amber-700">{message}</p> : null}
        </div>
      )}
    </section>
  );
}

function DeliveryZonesSection({ storeId,branches=[] }: {branches?:Branch[]; storeId: number }) {
  const bn = useBn();
  const { businessId } = useActiveBusiness();
  const [zones, setZones] = useState<DeliveryZone[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ name: "", areas: "", rate: "", threshold: "",remote:"",branch:"",min:"",max:"" });

  const load = useCallback(async () => {
    if (!businessId) return;
    const result = await fetchZones(businessId, storeId);
    if (result.ok && result.data) setZones(result.data);
    else setMessage(result.message);
  }, [businessId, storeId]);

  useEffect(() => {
    return scheduleLoad(() => load());
  }, [load]);

  async function addZone() {
    if (!businessId) return;
    const rate = Number(draft.rate);
    const areas = draft.areas
      .split(",")
      .map((area) => area.trim())
      .filter(Boolean);
    if (
      !draft.name.trim() ||
      areas.length === 0 ||
      !draft.rate.trim() ||
      !Number.isFinite(Number(draft.threshold)) || Number(draft.threshold)<0 ||
      !Number.isFinite(rate) ||
      rate < 0
    ) {
      setMessage("Enter a zone name, comma-separated areas, and a rate.");
      return;
    }
    setBusy(true);
    const result = await createZone(businessId, storeId, {
      name: draft.name.trim(),
      areas,
      rate,
      remoteFee:Number(draft.remote),...(draft.branch&&{branchId:Number(draft.branch)}),
      ...(draft.min&&{estimatedDaysMin:Number(draft.min)}),...(draft.max&&{estimatedDaysMax:Number(draft.max)}),
      ...(draft.threshold.trim() && {freeThreshold:Number(draft.threshold)}),
    });
    setBusy(false);
    if (result.ok) {
      setDraft({ name: "", areas: "", rate: "", threshold: "",remote:"",branch:"",min:"",max:"" });
      setMessage(null);
      await load();
    } else {
      setMessage(result.message);
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5">
      <h2 className="font-semibold text-slate-900">
        {bn ? "ডেলিভারি এলাকা" : "Delivery zones"}
      </h2>
      <p className="mt-1 text-sm text-slate-600">
        {bn
          ? "চেকআউটের সময় ক্রেতার এলাকা অনুযায়ী সার্ভারে খরচ গণনা হয়।"
          : "List exact cities or areas separated by commas. The shopper’s city or area must match one of them."}
      </p>

      {zones === null ? (
        <p className="mt-3 text-sm text-slate-500" role="status">
          {bn ? "লোড হচ্ছে…" : "Loading…"}
        </p>
      ) : (
        <>
          {zones.length > 0 ? (
            <ul className="mt-3 space-y-2">
              {zones.map((zone) => (
                <li
                  key={zone.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-sm"
                >
                  <span>
                    <span className="font-medium text-slate-900">
                      {zone.name}
                    </span>
                    <span className="ml-2 text-slate-500">
                      {branches.find(b=>b.id===zone.branchId)?.name??"Default branch"} · Remote ৳{zone.remoteFee??0} · {zone.areas.join(", ")}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="text-slate-700">
                      ৳{Number(zone.rate).toLocaleString()}
                      {zone.freeThreshold != null && <span> · {bn?"ফ্রি ডেলিভারি":"Free from"} ৳{zone.freeThreshold}</span>}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        if (businessId)
                          void (async () => {
                            setBusy(true);
                            const result = await deleteZone(
                              businessId,
                              storeId,
                              zone.id,
                            );
                            setBusy(false);
                            if (!result.ok) setMessage(result.message);
                            await load();
                          })();
                      }}
                    >
                      {bn ? "মুছে ফেলুন" : "Delete"}
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-slate-500">
              {bn
                ? "এখনও এলাকা যোগ করা হয়নি। ডেলিভারির জন্য অন্তত একটি এলাকা যোগ করুন।"
                : "No zones yet — add at least one so shoppers can choose delivery."}
            </p>
          )}

          <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_2fr_120px_auto]">
            <input
              value={draft.name}
              onChange={(event) =>
                setDraft({ ...draft, name: event.target.value })
              }
              placeholder={bn ? "অঞ্চলের নাম (ঢাকা)" : "Zone name (Dhaka)"}
              aria-label={bn ? "অঞ্চলের নাম" : "Zone name"}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <input
              value={draft.areas}
              onChange={(event) =>
                setDraft({ ...draft, areas: event.target.value })
              }
              placeholder={
                bn
                  ? "কমা দিয়ে এলাকার নাম লিখুন (ধানমন্ডি, গুলশান)"
                  : "Areas, comma-separated (Dhanmondi, Gulshan)"
              }
              aria-label={bn ? "এলাকা" : "Areas"}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <input
              value={draft.rate}
              onChange={(event) =>
                setDraft({ ...draft, rate: event.target.value })
              }
              placeholder={bn ? "খরচ ৳" : "Rate ৳"}
              aria-label={bn ? "ডেলিভারি খরচ" : "Delivery rate"}
              inputMode="decimal"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <p className="col-span-full text-sm">Use District/Area, area, thana, district, Outside Dhaka or * in that order of priority. The oldest matching zone wins ties. Remote fees still apply above the free threshold.</p>
            <select aria-label="Dispatch branch" className="rounded border p-2" value={draft.branch} onChange={e=>setDraft({...draft,branch:e.target.value})}><option value="">Default branch</option>{branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select>
            {(["remote","min","max"] as const).map((k,i)=><label key={k} className="text-sm">{["Remote fee ৳","Minimum days","Maximum days"][i]}<input type="number" min="0" className="block w-full rounded border p-2" value={draft[k]} onChange={e=>setDraft({...draft,[k]:e.target.value})}/></label>)}
            <input value={draft.threshold} onChange={e=>setDraft({...draft,threshold:e.target.value})}
              placeholder={bn?"ফ্রি ডেলিভারি শুরু ৳":"Free delivery from ৳ (optional)"}
              aria-label={bn?"ফ্রি ডেলিভারি শুরু":"Free delivery threshold"} inputMode="decimal"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm"/>
            <Button onClick={() => void addZone()} disabled={busy}>
              {bn ? "অঞ্চল যোগ করুন" : "Add zone"}
            </Button>
          </div>
          {message ? (
            <p className="mt-2 text-sm text-amber-700">{message}</p>
          ) : null}
        </>
      )}
    </section>
  );
}
