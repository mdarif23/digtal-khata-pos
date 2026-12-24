"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { fetchShopperMe, type ShopperMe } from "@/lib/shopper-client";

/**
 * Shopper account session (client). Token lives in localStorage per
 * storefront; the token is shopper-scoped only and is exchanged server-side
 * for data — the internal API token never reaches the browser.
 */

interface ShopperContextValue {
  token: string | null;
  profile: ShopperMe | null;
  ready: boolean;
  signIn: (
    mode: "login" | "register",
    payload: Record<string, unknown>,
  ) => Promise<{ ok: boolean; message: string }>;
  signOut: () => void;
  refresh: () => Promise<void>;
}

const ShopperContext = createContext<ShopperContextValue | null>(null);

function storageKey(storefrontId: number): string {
  return `ezpos-shopper-${storefrontId}`;
}

export function ShopperProvider({
  storefrontId,
  children,active=true,
}: {
  storefrontId: number;
  children: React.ReactNode;active?:boolean;
}) {
  const [token, setToken] = useState<string | null>(null);
  const [profile, setProfile] = useState<ShopperMe | null>(null);
  const generation=useRef(0);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    try {
      setToken(active?window.localStorage.getItem(storageKey(storefrontId)):null);
    } catch {
      /* Storage unavailable in private browsing. */
    }
    setReady(true);
  }, [active,storefrontId]);

  const refresh = useCallback(async () => {
    if (!token) {
      setProfile(null);
      return;
    }
    const current=++generation.current;
    const result = await fetchShopperMe(storefrontId, token);
    if(current!==generation.current)return;
    if (result.ok && result.data) {
      setProfile(result.data);
    } else {
      // Expired/invalid token: start clean.
      try {
        window.localStorage.removeItem(storageKey(storefrontId));
      } catch {
        /* Storage unavailable in private browsing. */
      }
      setToken(null);
      setProfile(null);
    }
  }, [storefrontId, token]);

  useEffect(() => {
    if (ready) void refresh();
  }, [ready, refresh]);

  const signIn = useCallback(
    async (mode: "login" | "register", payload: Record<string, unknown>) => {
      const { shopperSession } = await import("@/lib/shopper-client");
      const result = await shopperSession(mode, {
        storefrontId,
        ...payload,
      });
      if (result.ok && result.token) {
        try {
          window.localStorage.setItem(storageKey(storefrontId), result.token);
        } catch {
          /* Storage unavailable in private browsing. */
        }
        setToken(result.token);
        return { ok: true, message: result.message };
      }
      return { ok: false, message: result.message };
    },
    [storefrontId],
  );

  const signOut = useCallback(() => {
    generation.current++;
    try {
      window.localStorage.removeItem(storageKey(storefrontId));
    } catch {
      /* Storage unavailable in private browsing. */
    }
    setToken(null);
    setProfile(null);
  }, [storefrontId]);

  const value = useMemo(
    () => ({ token, profile, ready, signIn, signOut, refresh }),
    [token, profile, ready, signIn, signOut, refresh],
  );

  return <ShopperContext.Provider value={value}>{children}</ShopperContext.Provider>;
}

export function useShopper(): ShopperContextValue {
  const context = useContext(ShopperContext);
  if (!context) throw new Error("useShopper must be used inside ShopperProvider");
  return context;
}
