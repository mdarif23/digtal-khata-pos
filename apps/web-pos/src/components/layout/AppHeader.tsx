import { useMemo } from "react";
import { Link, useLocation } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { matchesNavigationUrl, navigation } from "@/config/navigation";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { NotificationBell } from "@/features/pos/components/pos/NotificationBell";

/**
 * Resolve the current page's title from the sidebar navigation config so the
 * header always names where you are — including report tabs that live on
 * query strings (`/reports?tab=profit`). Falls back to a humanized path
 * segment for drill-downs that have no nav entry.
 */
function resolveTitle(pathname: string, search: string): string {
  for (const item of navigation) {
    if (item.items) {
      for (const subItem of item.items) {
        if (matchesNavigationUrl(subItem.url, pathname, search, subItem.matchDescendants)) return subItem.title;
      }
      continue;
    }
    if (item.url && matchesNavigationUrl(item.url, pathname, search, item.matchDescendants)) {
      return item.title;
    }
  }

  const segment = pathname.split("/").filter(Boolean).pop();
  if (!segment) return "ezPos";
  return segment
    .replace(/[-:]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function AppHeader() {
  const location = useLocation();
  const canAsk = useSessionStore((state) => state.permissions.includes("*") || state.permissions.includes("ai.assistant.use"));
  const context = /^\/(?:reports|dashboard)(?:\/|$)/.test(location.pathname) ? "sales"
    : /^\/(?:inventory-health|inventory-intelligence|transfers)(?:\/|$)/.test(location.pathname) ? "inventory"
      : location.pathname.startsWith("/pricing/") ? "pricing"
        : location.pathname.startsWith("/customer/intelligence") ? "customers"
          : location.pathname === "/finance/scenarios" || location.pathname === "/finance/forecasts" ? "cash" : undefined;
  const title = useMemo(
    () => resolveTitle(location.pathname, location.search),
    [location.pathname, location.search],
  );

  return (
    <header className="sticky top-0 z-10 flex h-14 shrink-0 items-center gap-2 border-b bg-background/90 px-4 backdrop-blur">
      <SidebarTrigger aria-label="Toggle sidebar" />
      <Separator orientation="vertical" className="mr-1 h-5" />
      <span className="truncate text-sm font-medium text-muted-foreground">
        {title}
      </span>
      <div className="ml-auto flex items-center gap-2">
        {canAsk && context && <Link className="rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-muted"
          to={`/ai-assistant?context=${context}`}>Ask AI</Link>}
        <NotificationBell />
        <ThemeToggle />
      </div>
    </header>
  );
}
