"use client";
import { useBn } from "../locale";
import { accountText as tr } from "@/lib/account-text";

import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  CreditCard,
  Globe,
  LayoutDashboard,
  LifeBuoy,
  Package,
  Plug,
  Receipt,
  Settings,
  Store,
  Webhook,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useAuth } from "@/components/providers/auth-provider";

const NAV = [
  { href: "/account", label: "Overview", icon: Store },
  { href: "/account/orders", label: "Orders", icon: Package },
  { href: "/account/online-store", label: "Online store", icon: Globe },
  { href: "/account/integrations", label: "Integrations", icon: Plug },
  { href: "/account/webhooks", label: "Webhooks", icon: Webhook },
  {
    href: "/dashboard",
    label: "Business dashboard",
    icon: LayoutDashboard,
    external: true,
  },
  { href: "/account/subscription", label: "Subscription", icon: CreditCard },
  { href: "/account/billing", label: "Billing", icon: Receipt },
  { href: "/account/settings", label: "Settings", icon: Settings },
  { href: "/account/support", label: "Support", icon: LifeBuoy },
] as const;

export function AccountShell({ children }: { children: React.ReactNode }) {
  const bn = useBn();
  const { businesses, businessId, switchBusiness } = useActiveBusiness();
  const router = useRouter();
  const pathname = usePathname();
  const { status } = useAuth();
  const navigation = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const list = navigation.current;
    const active = list?.querySelector<HTMLAnchorElement>(
      'a[aria-current="page"]',
    );
    if (!list || !active) return;
    // Only move this horizontal list, preserving the page's scroll position.
    const reveal = () => {
      if (list.scrollWidth <= list.clientWidth) return;
      const link = active.getBoundingClientRect(),
        bar = list.getBoundingClientRect();
      if (link.left < bar.left || link.right > bar.right)
        list.scrollLeft += link.left - bar.left - (bar.width - link.width) / 2;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(list);
    return () => resize.disconnect();
  }, [pathname, status, bn]);

  useEffect(() => {
    if (status === "anonymous") router.replace("/sign-in");
  }, [status, router]);

  if (status !== "authenticated") {
    return (
      <p className="py-24 text-center text-sm text-slate-500" role="status">
        {status === "loading"
          ? tr(bn, "Loading your account…")
          : tr(bn, "Redirecting…")}
      </p>
    );
  }

  return (
    <div className="py-10 sm:py-14">
      <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 lg:px-8">
        {businessId && (
          <label className="mb-5 block text-sm font-semibold print:hidden">
            {bn ? "ব্যবসা" : "Business"}{" "}
            <select
              className="max-w-full p-2 border rounded-lg"
              value={businessId}
              onChange={(e) => switchBusiness(Number(e.target.value))}
            >
              {businesses.map((b) => (
                <option key={b.businessId} value={b.businessId}>
                  {b.businessName}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-[220px_minmax(0,1fr)] print:block">
          <nav className="min-w-0 print:hidden" aria-label={tr(bn, "Account navigation")}>
            <ul
              ref={navigation}
              className="flex gap-1 overflow-x-auto lg:flex-col"
            >
              {NAV.map((item) => {
                const active =
                  "external" in item
                    ? false
                    : item.href === "/account"
                      ? pathname === "/account"
                      : pathname.startsWith(item.href);
                return (
                  <li key={item.href}>
                    <Link
                      prefetch={false}
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "flex min-h-11 items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                        active
                          ? "bg-indigo-50 text-indigo-700"
                          : "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
                      )}
                    >
                      <item.icon className="size-4" aria-hidden="true" />
                      {tr(bn, item.label)}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div key={businessId} className="min-w-0">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
