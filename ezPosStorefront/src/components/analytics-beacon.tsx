"use client";

import { createContext, useContext, useEffect, useRef } from "react";
import { track } from "@/lib/analytics";

export const AnalyticsContext = createContext<number | null>(null);

export function TrackingProvider({value, children}: {value: number | null; children: React.ReactNode}) {
  return <AnalyticsContext.Provider value={value}>{children}</AnalyticsContext.Provider>;
}

export function AnalyticsBeacon({ storefrontId, productId }: { storefrontId: number; productId?: number }) {
  const last = useRef("");
  useEffect(() => {
    const key = storefrontId + "/" + productId;
    if (last.current === key) return;
    last.current = key;
    track(storefrontId, productId ? "product_view" : "visit", productId);
  }, [storefrontId, productId]);
  return null;
}

export function useTrackedCheckout(hasCart: boolean) {
  const id = useContext(AnalyticsContext);
  const started = useRef<number | null>(null);
  useEffect(() => {
    if (id && hasCart && started.current !== id) {
      started.current = id;
      track(id, "checkout_start");
    }
  }, [id, hasCart]);
  return id;
}
