"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  clearAccessToken,
  fetchMe,
  refreshSession,
  refreshDelay,
  signOut as authSignOut,
  type BusinessMembership,
  type SessionUser,
} from "@/lib/api/auth";

type AuthStatus = "loading" | "authenticated" | "anonymous";

interface AuthContextValue {
  status: AuthStatus;
  user: SessionUser | null;
  businesses: BusinessMembership[];
  refresh: () => Promise<void>;
  onSignedIn: () => Promise<void>;
  onSignedOut: () => void;
}

// Public calls to action only change when a session is actually present.
// Resolving a guest session should not render the pricing grid again.
const SignedInContext = createContext(false);
const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<SessionUser | null>(null);
  const [businesses, setBusinesses] = useState<BusinessMembership[]>([]);
  const [paused, setPaused] = useState(false);

  const refresh = useCallback(async () => {
    const me = await fetchMe();
    if (me) {
      setUser(me.user);
      setBusinesses(me.businesses);
      setStatus("authenticated");
    } else {
      setUser(null);
      setBusinesses([]);
      setStatus("anonymous");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function restore() {
      // Restore the session from the HttpOnly refresh cookie on first load.
      const restored = await refreshSession();
      if (cancelled) return;
      if (!restored && refreshDelay()) {
        setPaused(true);
        retry = setTimeout(restore, refreshDelay() + 100);
        return;
      }
      setPaused(false);
      if (restored) await refresh();
      else setStatus("anonymous");
    }
    void restore();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [refresh]);

  const onSignedIn = useCallback(async () => {
    await refresh();
  }, [refresh]);

  const onSignedOut = useCallback(() => {
    sessionStorage.removeItem("ez-new-business");
    sessionStorage.removeItem("ez-mode");
    localStorage.removeItem("ez-plan");
    localStorage.removeItem("ezpos-active-business");
    authSignOut();
    clearAccessToken();
    setUser(null);
    setBusinesses([]);
    setStatus("anonymous");
  }, []);

  const value = useMemo(
    () => ({ status, user, businesses, refresh, onSignedIn, onSignedOut }),
    [status, user, businesses, refresh, onSignedIn, onSignedOut],
  );

  return (
    <AuthContext.Provider value={value}>
      {paused && <p role="status" className="bg-amber-50 p-3 text-center text-amber-950">
        Session temporarily busy. Retrying automatically. · কিছুক্ষণ পর আবার চেষ্টা করা হবে।
      </p>}
      <SignedInContext.Provider value={status === "authenticated"}>
        {children}
      </SignedInContext.Provider>
    </AuthContext.Provider>
  );
}

// Streamed boundaries may hydrate after session restoration.
// The first render must match the loading shell sent by the server.
const subscribeHydration = () => () => {};
const hydrated = () => true;
const serverSnapshot = () => false;
const emptyMemberships: BusinessMembership[] = [];
export function useSignedIn() {
  const signedIn = useContext(SignedInContext);
  return useSyncExternalStore(
    subscribeHydration,
    () => signedIn,
    serverSnapshot,
  );
}

export function useAuth(): AuthContextValue {
  const ready = useSyncExternalStore(
    subscribeHydration,
    hydrated,
    serverSnapshot,
  );
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return ready
    ? ctx
    : { ...ctx, status: "loading", user: null, businesses: emptyMemberships };
}
