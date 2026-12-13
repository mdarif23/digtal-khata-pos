"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { fetchStorefront, STOREFRONT_BASE_DOMAIN, type StorefrontDetail } from "@/lib/api/online-store";
import { useBn } from "../locale";
import { posLink, storeState } from "./store-actions";
import { scheduleLoad } from "@/lib/schedule-load";

const Workspace = createContext<{ store: StorefrontDetail; refresh: () => Promise<void> } | null>(null);
export function useStoreWorkspace() {
  const value = useContext(Workspace);
  if (!value) throw Error("Missing store workspace");
  return value;
}
export function StoreShell({ children }: { children: ReactNode }) {
  const { businessId, business } = useActiveBusiness();
  const id = Number(useParams<{ id: string }>().id);
  const bn = useBn();
  if (!businessId || !Number.isSafeInteger(id) || id < 1)
    return (
      <Link href="/account/online-store">
        {bn ? "ব্যবসা ও স্টোর বেছে নিন" : "Choose your business and store"}
      </Link>
    );
  return (
    <ScopedStore
      key={businessId + "-" + id}
      business={businessId}
      name={business?.businessName ?? ""}
      id={id}
    >
      {children}
    </ScopedStore>
  );
}
function ScopedStore({
  children,
  business,
  name,
  id,
}: {
  children: ReactNode;
  business: number;
  name: string;
  id: number;
}) {
  const bn = useBn();
  const pathname = usePathname();
  const [store, setStore] = useState<StorefrontDetail>();
  const [error, setError] = useState(false);
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++seq.current;
    const r = await fetchStorefront(business, id);
    if (seq.current !== current) return;
    if (!r.ok || !r.data?.access || r.data.id !== id || r.data.businessId !== business) {
      setError(true);
      setStore(undefined);
      return;
    }
    setStore(r.data);
    setError(false);
  }, [business, id]);
  useEffect(() => scheduleLoad(refresh), [refresh]);
  const base = "/account/online-store/" + id;
  const segment = pathname.slice(base.length + 1).split("/")[0];
  const back = (
    <Link href="/account/online-store" className="text-sm text-indigo-700">
      ← {bn ? "সব স্টোর" : "All stores"} · {name} #{business}
    </Link>
  );
  if (error)
    return (
      <div className="space-y-3">
        {back}
        <p role="alert">
          {bn ? "এই ব্যবসায় স্টোরটি খোলা যায়নি।" : "Could not open this store for the active business."}
        </p>
        <button onClick={() => void refresh()}>{bn ? "আবার চেষ্টা" : "Retry"}</button>
      </div>
    );
  if (!store?.access)
    return (
      <div>
        {back}
        <p role="status">{bn ? "লোড হচ্ছে…" : "Loading store…"}</p>
      </div>
    );
  const a = store.access;
  const tabs: [string, string, string, boolean, string?][] = [
    ["", "Overview", "সারাংশ", true],
    ["orders", "Orders", "অর্ডার", a.orders, posLink(business, id)],
    ["products", "Products", "পণ্য", a.catalog],
    ["customers", "Customers", "ক্রেতা", a.customers, posLink(business, id, "/customer")],
    ["customize", "Store design", "ডিজাইন", a.design],
    ["pages", "Pages", "পেজ", a.manage],
    ["delivery", "Delivery", "ডেলিভারি", a.manage, base + "/settings#delivery"],
    ["analytics", "Analytics", "বিশ্লেষণ", a.reports],
    ["growth","Online offers","অনলাইন অফার",a.manage],
    ["marketing", "Marketing", "বিপণন", a.marketing, posLink(business, id, "/pricing/campaigns")],
    [
      "domains",
      "Domains",
      "ডোমেইন",
      a.domains || (a.manage && store.domains.some((d) => d.kind === "custom")),
    ],
    ["settings", "Settings", "সেটিংস", a.manage],
  ];
  const allowed = tabs.filter((t) => t[3]);
  return (
    <div className="min-w-0 space-y-5">
      <header className="space-y-2 break-words">
        {back}
        <div className="flex items-center flex-wrap gap-3">
          <h1 className="text-2xl font-semibold text-slate-900 break-all">{store.name}</h1>
          <span
            className={
              "text-xs rounded-full px-3 py-1 font-medium " +
              (store.status === "published"
                ? "bg-emerald-100 text-emerald-900"
                : "bg-slate-100 text-slate-700")
            }
          >
            {storeState(store.status, store.publishedVersionId, bn)}
          </span>
          {store.changed && (
            <span className="text-sm text-amber-800">
              {bn ? "অপ্রকাশিত পরিবর্তন" : "Unpublished changes"}
            </span>
          )}
        </div>
        <p className="break-all text-sm text-slate-500">
          {store.subdomain}.{STOREFRONT_BASE_DOMAIN} · #{id}
        </p>
      </header>
      <nav
        aria-label={bn ? "স্টোরের বিভাগ" : "Store sections"}
        className="flex flex-wrap gap-1 border-b border-slate-200 pb-2"
      >
        {allowed.map(([key, en, bd, , url]) => {
          const active = segment === key;
          const cls =
            "rounded-lg px-3 py-2 text-sm font-medium " +
            (active ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100");
          const label = bn ? bd : en;
          return url ? (
            <a key={key} className={cls} href={url}>
              {label}
              {key !== "delivery" && " ↗"}
            </a>
          ) : (
            <Link
              key={key}
              className={cls}
              href={base + (key ? "/" + key : "")}
              aria-current={active ? "page" : undefined}
            >
              {label}
            </Link>
          );
        })}
      </nav>
      {allowed.some((t) => t[0] === segment && !t[4]) ? (
        <Workspace.Provider value={{ store, refresh }}>{children}</Workspace.Provider>
      ) : (
        <p role="alert">
          {bn ? "এই বিভাগে অনুমতি নেই।" : "This section is unavailable for your role or plan."}
        </p>
      )}
    </div>
  );
}
