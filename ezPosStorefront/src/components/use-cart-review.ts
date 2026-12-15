"use client";
import { useEffect, useState } from "react";
import type { CartItem } from "./cart-context";

type Row = { variantId: number; price?: number; pickup: boolean; reason: string | null };
export function useCartReview(storefrontId: number, items: CartItem[],pickupBranchId?:number,deliveryZoneId?:number|null) {
  const key = JSON.stringify({
    storefrontId,
    reviewOnly: true,pickupBranchId,deliveryZoneId,
    lines: items.map(({ variantId, quantity }) => ({ variantId, quantity })),
  });
  const [result, setResult] = useState<{ key: string; rows: Row[]; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!items.length) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch("/api/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: key,
          signal: controller.signal,
        });
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.data?.rows))
          throw new Error(body.message || "Cart review failed.");
        if (!controller.signal.aborted) setResult({ key, rows: body.data.rows });
      } catch (e) {
        if (!controller.signal.aborted)
          setResult({ key, rows: [], error: e instanceof Error ? e.message : "Cart review failed." });
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, items.length, retry]);
  const current = result?.key === key ? result : undefined;
  const rows = current?.rows ?? [];
  const message = !current
    ? "Checking availability…"
    : (current.error ?? (rows.some((r) => r.reason) ? "Review unavailable items in your cart." : null));
  return {
    rows,
    message,
    canPickup: !message && rows.every((r) => r.pickup),
    retry: () => {
      setResult(undefined);
      setRetry((v) => v + 1);
    },
  };
}
