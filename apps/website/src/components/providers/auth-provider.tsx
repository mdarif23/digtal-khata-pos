"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
  const requestId = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelMembershipCheck = useCallback(() => {
    requestId.current++;
    clearTimeout(retry.current);
  }, []);

  const refresh = useCallback(async function refreshMembership() {
    const id = ++requestId.current;
    clearTimeout(retry.current);
    const me = await fetchMe();
    if (id !== requestId.current) return;
    if (me === undefined) {
      setPaused(true);
      retry.current = setTimeout(refreshMembership, Math.max(refreshDelay(), 5000));
      return;
    }
    setPaused(false);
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
    const initialId = requestId.current;
    async function restore() {
      // Restore the session from the HttpOnly refresh cookie on first load.
      const restored = await refreshSession();
      if (cancelled || initialId !== requestId.current) return;
      if (!restored && refreshDelay()) {
        setPaused(true);
        retry.current = setTimeout(restore, refreshDelay() + 100);
        return;
      }
      setPaused(false);
      if (restored) await refresh();
      else setStatus("anonymous");
    }
    void restore();
    return () => {
      cancelled = true;
      cancelMembershipCheck();
    };
  }, [refresh, cancelMembershipCheck]);

  useEffect(() => {
    if (status !== "authenticated") return;
    const revalidate = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("focus", revalidate);
    window.addEventListener("online", revalidate);
    window.addEventListener("ezpos:subscription-changed", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("online", revalidate);
      window.removeEventListener("ezpos:subscription-changed", revalidate);
    };
  }, [status, refresh]);

  const onSignedIn = useCallback(async () => {
    await refresh();
  }, [refresh]);

  const onSignedOut = useCallback(() => {
    cancelMembershipCheck();
    setPaused(false);
    sessionStorage.removeItem("ez-new-business");
    sessionStorage.removeItem("ez-mode");
    localStorage.removeItem("ez-plan");
    localStorage.removeItem("ezpos-active-business");
    authSignOut();
    clearAccessToken();
    setUser(null);
    setBusinesses([]);
    setStatus("anonymous");
  }, [cancelMembershipCheck]);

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
