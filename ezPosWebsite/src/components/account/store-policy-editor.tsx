"use client";
import { MerchantAccountPanel } from "./merchant-account-panel";
import { WebsiteCheckoutFields } from "./website-checkout-fields";
import { useState } from "react";
import { useBn } from "../locale";
import { getPolicy, savePolicy, type Integration, type StorePolicy } from "@/lib/api/integrations";

export function StorePolicyEditor({
  business,
  sources,
  store,
  branch,
  locked,
  reload,
}: {
  business: number;
  sources: { id: number; name: string }[];
  store: Integration;
  branch: string;
  locked: boolean;
  reload: () => Promise<void>;
}) {
  const bn = useBn();
  const t = (en: string, bd: string) => (bn ? bd : en);
  const [policy, set] = useState<StorePolicy>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [filter, search] = useState("");
  const [applied, apply] = useState("");
  const [pages, page] = useState([0]);
  async function find(q: string, history: number[]) {
    if (!policy || busy) return;
    wait(true);
    fail("");
    const result = await getPolicy(business, store.id, q, history[history.length - 1]);
    wait(false);
    if (
      !result.ok ||
      !result.data ||
      result.data.revision !== policy.revision ||
      result.data.locationId !== policy.locationId
    ) {
      fail(
        t(
          "Search unavailable or settings changed. Reopen settings before trying again.",
          "অনুসন্ধান ব্যর্থ বা সেটিংস বদলেছে। সেটিংস আবার খুলুন।",
        ),
      );
      return;
    }
    const { catalog, nextProduct } = result.data;
    set((current) => (current ? { ...current, catalog, nextProduct: nextProduct ?? null } : current));
    apply(q);
    search(q);
    page(history);
  }
  const selected = new Set(policy?.productIds);
  const button =
    "rounded-lg border border-slate-300 px-3 py-2 bg-white text-slate-800 disabled:opacity-50";
  async function read() {
    wait(true);
    fail("");
    const result = await getPolicy(business, store.id);
    wait(false);
    if (!result.ok || result.data?.locationId !== store.locationId) {
      fail(result.message);
      return;
    }
    set(result.data);
    page([0]);
    apply("");
    search("");
  }
  return (
    <section className="space-y-3">
      {!policy && (
        <button
          disabled={locked || busy}
          className="font-medium text-indigo-700 underline underline-offset-4"
          onClick={read}
        >
          {t("Review catalog & stock settings", "ক্যাটালগ ও স্টক সেটিংস দেখুন")}
        </button>
      )}
      {error && (
        <p role="alert" className="text-red-800">
          {error}
        </p>
      )}
      {policy?.merchant && (
        <MerchantAccountPanel
          business={business}
          site={store.id}
          status={policy.merchant}
          disabled={locked || busy}
          wait={wait}
          updated={(merchant) => set((current) => (current ? { ...current, merchant } : current))}
        />
      )}
      {policy && (
        <form
          className="space-y-4 rounded-xl bg-slate-50 p-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              locked ||
              busy ||
              !window.confirm(
                store.name +
                  " · " +
                  branch +
                  " · " +
                  (store.platform === "custom_storefront"
                    ? t(
                        "Apply these live checkout, payment and inventory settings? Delivery charges and tax require v2 checkout.",
                        "লাইভ চেকআউট, পেমেন্ট ও মজুতের সেটিংস বদলাবেন? ডেলিভারি চার্জ ও করের জন্য v2 চেকআউট প্রয়োজন।",
                      )
                    : (policy.customerProfiles
                        ? t(
                            "Allow sharing customer names, phone numbers and email addresses with this store. ",
                            "এই স্টোরে গ্রাহকের নাম, ফোন ও ইমেইল পাঠানো হবে। ",
                          )
                        : "") +
                      t(
                        "Apply stock rules now? Sync stock to update WooCommerce. Excluded items stay listed until you remove them in WooCommerce.",
                        "স্টক নিয়ম চালু করবেন? WooCommerce-এ স্টক সিঙ্ক করুন। বাদ দেওয়া পণ্য সাইট থেকে আলাদাভাবে সরাতে হবে।",
                      )),
              )
            )
              return;
            wait(true);
            const result = await savePolicy(business, store.id, policy);
            if (result.ok) {
              set(undefined);
              await reload();
            } else fail(result.message);
            wait(false);
          }}
        >
          <h4 className="font-semibold">
            {store.name} · {branch} · BDT · {t("Revision", "সংস্করণ")} {policy.revision}
          </h4>
          {policy.checkout && (
            <WebsiteCheckoutFields
              value={policy.checkout}
              change={(checkout) => set({ ...policy, checkout })}
              branches={sources.filter((s) => s.id !== store.locationId)}
              disabled={busy || locked}
            />
          )}
          {policy.customerProfiles !== undefined && (
            <fieldset className="space-y-2 rounded-lg border bg-white p-3">
              <legend className="px-1 font-semibold">{t("Automatic updates", "স্বয়ংক্রিয় আপডেট")}</legend>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={policy.categories === true}
                  onChange={(e) => set({ ...policy, categories: e.target.checked })}
                />
                {t(
                  "Include active top-level categories with new products. Existing listings keep their categories.",
                  "নতুন পণ্যে সক্রিয় মূল ক্যাটাগরি যোগ করুন। পুরোনো পণ্যের ক্যাটাগরি অপরিবর্তিত থাকবে।",
                )}
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={policy.updatePrices === true}
                  onChange={(e) => set({ ...policy, updatePrices: e.target.checked })}
                />
                {t(
                  "Update prices on linked listings every five minutes",
                  "প্রতি পাঁচ মিনিটে সংযুক্ত পণ্যের দাম হালনাগাদ করুন",
                )}
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={policy.customerProfiles}
                  onChange={(e) => set({ ...policy, customerProfiles: e.target.checked })}
                />
                {t(
                  "Share customer profiles hourly with WooCommerce",
                  "প্রতি ঘণ্টায় WooCommerce-এ গ্রাহকের তথ্য পাঠান",
                )}
              </label>
              <p className="text-xs text-slate-700">
                {t(
                  "Only enable with permission to share all customers who have email addresses. Includes name, email and phone. Existing profiles with matching emails can be updated. Turning this off stops future transfers. Copies already sent remain in WooCommerce.",
                  "অনুমতি থাকলেই ইমেইল থাকা সব গ্রাহকের নাম, ইমেইল ও ফোন শেয়ার করুন। একই ইমেইলের প্রোফাইল বদলাতে পারে। বন্ধ করলে আগের কপি WooCommerce-এ থেকে যাবে।",
                )}
              </p>
            </fieldset>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <label>
              {t("Price source", "দামের উৎস")}
              <select
                className={button + " block w-full"}
                value={policy.priceMode}
                onChange={(e) =>
                  set({ ...policy, priceMode: e.target.value === "base" ? "base" : "channel" })
                }
              >
                <option value="channel">
                  {t("WooCommerce price list or base", "WooCommerce তালিকা বা সাধারণ দাম")}
                </option>
                <option value="base">{t("Base selling price", "সাধারণ বিক্রয় মূল্য")}</option>
              </select>
            </label>
            <label>
              {t("Units to keep back per variant", "প্রতি ভ্যারিয়েন্টে সংরক্ষিত সংখ্যা")}
              <input
                type="number"
                required
                min="0"
                max="1000000"
                step="1"
                className={button + " block w-full"}
                value={policy.buffer}
                onChange={(e) => set({ ...policy, buffer: Number(e.target.value) })}
              />
            </label>
          </div>
          <p>
            {t(
              "Reserved orders and unavailable batches are deducted first. An existing allocation limits the remaining units.",
              "আগে রিজার্ভ অর্ডার ও অনুপযুক্ত ব্যাচ বাদ যাবে। বরাদ্দ থাকলে সেই সীমা প্রযোজ্য।",
            )}
          </p>
          <label className="flex gap-2">
            <input
              type="checkbox"
              checked={policy.productIds === null}
              onChange={(e) => set({ ...policy, productIds: e.target.checked ? null : [] })}
            />
            {t("Include every active product, including future additions", "নতুনসহ সব সক্রিয় পণ্য")}
          </label>
          {policy.productIds !== null && (
            <p>
              {t("Selected", "নির্বাচিত")} · {selected.size}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <input
              className={button + " min-w-0 flex-1"}
              maxLength={100}
              disabled={busy}
              aria-label={t("Find a product", "পণ্য খুঁজুন")}
              placeholder={t("Name or SKU", "নাম বা SKU")}
              value={filter}
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void find(filter.trim(), [0]);
                }
              }}
            />
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => find(filter.trim(), [0])}
            >
              {t("Search", "খুঁজুন")}
            </button>
            {applied && (
              <button type="button" className={button} disabled={busy} onClick={() => find("", [0])}>
                {t("Clear", "মুছুন")}
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={button}
              disabled={busy || pages.length === 1}
              onClick={() => find(applied, pages.slice(0, -1))}
            >
              {t("Previous", "আগের")}
            </button>
            <span>
              {t("Page", "পৃষ্ঠা")} {pages.length} {applied && " · " + applied}
            </span>
            <button
              type="button"
              className={button}
              disabled={busy || !policy.nextProduct}
              onClick={() => find(applied, [...pages, policy.nextProduct!])}
            >
              {t("Next", "পরের")}
            </button>
          </div>
          {selected.size > 5000 && (
            <p role="alert">
              {t(
                "Choose up to 5,000 individual products or include all.",
                "৫,০০০টি পর্যন্ত পণ্য বেছে নিন অথবা সবগুলো রাখুন।",
              )}
            </p>
          )}
          <div className="max-h-52 overflow-auto rounded-lg bg-white p-3">
            {!policy.catalog.length && <p>{t("No matching products", "কোনো পণ্য পাওয়া যায়নি")}</p>}
            {policy.catalog.map((item) => (
              <label key={item.id} className="flex gap-2 border-b border-slate-100 py-2">
                <input
                  type="checkbox"
                  disabled={
                    policy.productIds === null ||
                    busy ||
                    (selected.size >= 5000 && !selected.has(item.id))
                  }
                  checked={policy.productIds === null || selected.has(item.id)}
                  onChange={(e) => {
                    if (e.target.checked) selected.add(item.id);
                    else selected.delete(item.id);
                    set({ ...policy, productIds: [...selected] });
                  }}
                />
                {item.name} · {item.skus || "#" + item.id} ·{" "}
                {item.unsupported
                  ? t("Check product type, SKU and price", "পণ্যের ধরন, SKU ও মূল্য যাচাই করুন")
                  : item.stage === "review"
                    ? t("Review export", "এক্সপোর্ট যাচাই করুন")
                    : store.platform === "custom_storefront"
                      ? t("Website", "ওয়েবসাইট")
                      : item.matched
                        ? t("Linked", "সংযুক্ত")
                        : t("Unlinked", "সংযোগ নেই")}
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <button className={button} disabled={busy || locked || selected.size > 5000}>
              {t("Save settings", "সংরক্ষণ করুন")}
            </button>
            <button
              type="button"
              disabled={busy}
              className={button}
              onClick={() => {
                set(undefined);
                fail("");
              }}
            >
              {t("Cancel", "বাতিল")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
