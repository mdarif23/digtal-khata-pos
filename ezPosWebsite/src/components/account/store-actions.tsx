"use client";
import { useState } from "react";
import {
  createStorePreview,
  STOREFRONT_BASE_DOMAIN,
  type StoreAccess,
  type StorefrontSummary,
  type StoreQueue,
} from "@/lib/api/online-store";
import { posUrl } from "@/lib/pos-url";
import { useBn } from "../locale";

export function posLink(business: number, store: number, path = "/online-orders", queue?: StoreQueue) {
  const url = new URL(posUrl(business));
  url.pathname = path;
  if (path === "/online-orders") {
    url.searchParams.set("storefrontId", String(store));
    if (queue) url.searchParams.set("queue", queue);
  }
  return url.href;
}
export function storeState(status: string, published: number | null, bn: boolean) {
  if (status === "published") return bn ? "চালু" : "Live";
  if (status === "suspended") return bn ? "স্থগিত" : "Suspended";
  if (status === "archived") return bn ? "সংরক্ষিত" : "Archived";
  if (status === "preview") return bn ? "প্রিভিউ" : "Preview";
  return published ? (bn ? "বন্ধ" : "Paused") : bn ? "খসড়া" : "Draft";
}
export function StoreActions({
  business,
  store,
  access,
  onPreview,
}: {
  business: number;
  store: Pick<StorefrontSummary, "id" | "status" | "subdomain">;
  access: StoreAccess;
  onPreview?: () => void;
}) {
  const bn = useBn();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const url = "https://" + store.subdomain + "." + STOREFRONT_BASE_DOMAIN;
  async function preview() {
    const tab = window.open("about:blank", "_blank");
    if (!tab) {
      setMessage(bn ? "পপ-আপ চালু করে আবার চেষ্টা করুন" : "Allow pop-ups and retry.");
      return;
    }
    tab.opener = null;
    setBusy(true);
    setMessage("");
    const r = await createStorePreview(business, store.id);
    setBusy(false);
    if (!r.ok || !r.data?.token) {
      tab.close();
      setMessage(bn ? "প্রিভিউ খোলা যায়নি" : "Preview unavailable. Try again.");
      return;
    }
    tab.location.replace(url + "/?preview=" + encodeURIComponent(r.data.token));
    onPreview?.();
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setMessage(bn ? "লিংক কপি হয়েছে" : "Link copied");
    } catch {
      setMessage(url);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm font-medium text-indigo-700">
      {access.design && ["published", "draft", "preview"].includes(store.status) && (
        <button disabled={busy} onClick={preview}>
          {bn ? "প্রিভিউ" : "Preview"}
        </button>
      )}
      {store.status === "published" && (
        <>
          <button onClick={copy}>{bn ? "লিংক কপি" : "Copy link"}</button>
          <a target="_blank" rel="noopener noreferrer" href={url}>
            {bn ? "স্টোর দেখুন" : "View live"} ↗
          </a>
        </>
      )}
      {message && (
        <small role="status" className="break-all">
          {message}
        </small>
      )}
    </div>
  );
}
