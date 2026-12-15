"use client";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { track, type EventName } from "@/lib/events";
const routes: Record<string, EventName> = {
  "/": "homepage_viewed",
  "/pricing": "pricing_viewed",
  "/demo": "product_demo_started",
  "/sign-up": "signup_started",
  "/contact-sales": "contact_sales_started",
};
export function Views() {
  const path = usePathname(),
    last = useRef("");
  useEffect(() => {
    if (last.current === path) return;
    last.current = path;
    const event =
      routes[path] ??
      (path.startsWith("/features/")
        ? "feature_viewed"
        : path.startsWith("/industries/")
          ? "industry_viewed"
          : null);
    if (event) track(event);
  }, [path]);
  return null;
}
