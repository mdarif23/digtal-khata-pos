import axios from "axios";
import {forgetResume,readResume} from "../features/pos/offline/resume.js";
import { selectBusiness } from "../auth/businessSelection";
import {
  useSessionStore,
  type BusinessMode,
  type SessionLocation,
} from "../auth/sessionStore";
import {
  bindTerminalScope,
  clearTerminalScope,
  currentTerminalId,
  persistTerminalBinding,
} from "../auth/terminalBinding";

// Runtime override first (LAN deployments edit public/config.js — no
// rebuild), then the build-time env, then the dev default.
const runtimeApiUrl =
  typeof window !== "undefined" &&
  (window as { ezposConfig?: { apiUrl?: string } }).ezposConfig?.apiUrl;
const baseURL = runtimeApiUrl || import.meta.env.VITE_API_URL || "http://localhost:3000/api";
let storeRuntime = typeof window !== "undefined" &&
  (window as { ezposConfig?: { storeMode?: boolean } }).ezposConfig?.storeMode === true;
export function onStoreServer() { return storeRuntime; }

const api = axios.create({
  baseURL,
});

/**
 * Absolute base for raw fetch / link-href API calls (product import upload,
 * export downloads) that bypass the axios instance. Same resolution order as
 * the instance baseURL so non-axios requests work in dev, LAN, and prod.
 */
export const API_BASE_URL = baseURL;
// Token-only public surfaces must never initiate a staff refresh or send
// the currently bound register's headers.
export const publicApi = axios.create({ baseURL });

/**
 * Session bootstrap (multi-tenancy).
 *
 * The signed-in user's access token is held in memory and restored from the
 * backend's HttpOnly refresh cookie on startup — never persisted in
 * localStorage. Every request carries the token AND the active business id
 * (X-Business-Id header): the backend requires the header on every
 * business-scoped route and verifies ownership itself. A 401 triggers one
 * silent refresh-and-retry; a failed refresh redirects to the website to
 * sign in again. All authorization is still enforced by the backend.
 *
 * IMPORTANT: every request in this module MUST go through the configured
 * `api` instance. The bare `axios` library has no baseURL, so calls resolve
 * against the page origin (localhost:5173) and 404 on the Vite dev server.
 */

const WEBSITE_URL =
  import.meta.env.VITE_WEBSITE_URL || "http://localhost:3001";

let accessToken: string | null = null;
let activeBusinessId: number | null = null;
let activeLocationId: number | null = null;
let sessionUser: SessionUser | null = null;
let bootstrapPromise: Promise<void> | null = null;

const ACTIVE_LOCATION_KEY = "ezpos-active-location";
const businessKey = "ezpos-tab-business-";
function requestedShop(userId?: number) {
  const ids = new URLSearchParams(window.location.search).getAll("business");
  if (ids.length) return ids.length === 1 ? ids[0]! : "";
  if (activeBusinessId !== null) return String(activeBusinessId);
  try { return sessionStorage.getItem(businessKey + userId); } catch { return null; }
}

export class SessionPaused extends Error {
  constructor(public readonly seconds: number) {
    super("Session temporarily unavailable");
  }
}
const OFFLINE_SESSION_KEY = "ezpos-offline-session";
const OFFLINE_SESSION_TTL_MS = 7 * 24 * 3600_000; // refresh-token TTL parity

/**
 * Offline session fallback (Phase 3): when the refresh cookie cannot be
 * restored because the DEVICE is offline, a previously cached session
 * snapshot (saved at every successful bootstrap, expired with the refresh
 * TTL) lets the POS mount in offline mode. Authorization is still
 * backend-enforced — offline work happens in the local engine and is
 * re-validated at sync time. A revoked user/terminal takes effect at the
 * first contact, or when the snapshot expires.
 */
let offlineFallbackActive = false;
class OfflineReconnectError extends Error {}
class StoreNetworkRedirect extends Error {}

export function isOfflineFallbackActive(): boolean {
  return offlineFallbackActive;
}

function saveOfflineSessionSnapshot(): void {
  try {
    const store = useSessionStore.getState();
    localStorage.setItem(
      OFFLINE_SESSION_KEY,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        user: store.user,
        businessId: store.businessId,
        businessName: store.businessName,
        businessMode: store.businessMode,
        locations: store.locations,
        activeLocationId: store.activeLocationId,
        permissions: store.permissions,
        roleSlug: store.roleSlug,
        roleName: store.roleName,
      }),
    );
  } catch {
    // localStorage unavailable — no offline fallback for this device.
  }
}

function tryRestoreOfflineSession(): boolean {
  if (storeRuntime) return false;
  if (navigator.onLine) return false;
  try {
    const raw = localStorage.getItem(OFFLINE_SESSION_KEY);
    if (!raw) return false;
    const snapshot = JSON.parse(raw) as {
      savedAt: string;
      user: SessionUser & { id?: number };
      businessId: number | null;
      businessName?: string | null;
      businessMode?: BusinessMode | null;
      locations: SessionLocation[];
      activeLocationId: number | null;
      permissions: string[];
      roleSlug: string | null;
      roleName: string | null;
    };
    if (
      snapshot.businessId === null || Date.now() - new Date(snapshot.savedAt).getTime() >
      OFFLINE_SESSION_TTL_MS
    ) {
      return false;
    }
    accessToken = null;
    const requested = requestedShop(snapshot.user.id);
    if (requested !== null && requested !== String(snapshot.businessId)) return false;
    activeBusinessId = snapshot.businessId;
    activeLocationId = snapshot.activeLocationId;
    sessionUser = snapshot.user;
    offlineFallbackActive = true;
    useSessionStore.getState().setSession({
      user: snapshot.user,
      businessId: snapshot.businessId,
      businessName: snapshot.businessName ?? null,
      businessMode: snapshot.businessMode ?? null,
      roleSlug: snapshot.roleSlug,
      roleName: snapshot.roleName,
      roles: [],
      permissions: snapshot.permissions ?? [],
    });
    useSessionStore
      .getState()
      .setLocationContext(snapshot.locations ?? [], snapshot.activeLocationId);
    return true;
  } catch {
    return false;
  }
}

export interface SessionUser {
  id?: number | undefined;
  fullName?: string | undefined;
  email?: string | undefined;
  roleSlug?: string | undefined;
  roleName?: string | undefined;
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function getActiveBusinessId(): number | null {
  return activeBusinessId;
}

export function getActiveLocationId(): number | null {
  return activeLocationId;
}

/**
 * Switches the active location: persists the choice for this user/business
 * pair and reloads the app so every store refetches against the new
 * location (guaranteed cache invalidation). The backend validates the
 * selection on every request — this only shapes what we ask for.
 */
export function switchLocation(locationId: number): void {
  const user = getSessionUser();
  const scope = user?.id != null ? `u${user.id}` : "?";
  try {
    localStorage.setItem(
      ACTIVE_LOCATION_KEY,
      `${scope}b${activeBusinessId}l${locationId}`,
    );
  } catch {
    // localStorage unavailable — the switch still applies for this session.
  }
  activeLocationId = locationId;
  useSessionStore.getState().setLocationContext(
    useSessionStore.getState().locations,
    locationId,
  );
  window.location.reload();
}

export function getSessionUser(): SessionUser | null {
  return sessionUser;
}

/** The terminal bound to this session, if any. */
export function getBoundTerminalId(): number | null {
  return currentTerminalId();
}

/**
 * Binds ("this PC is terminal X") or clears the terminal binding and
 * reloads: cart/outbox scopes are terminal-keyed, so a reload guarantees
 * every store refetches against the new scope (same convention as
 * switchLocation).
 */
export function bindThisTerminal(terminalId: number | null): void {
  const user = getSessionUser()?.id ?? "?";
  persistTerminalBinding(user, activeBusinessId ?? "?", terminalId);
  window.location.reload();
}

export function clearSession(): void {
  forgetResume();
  resetMemory();
}
function resetMemory(){
  clearTerminalScope();
  resumeUntil=0;
  accessToken = null;
  activeBusinessId = null;
  activeLocationId = null;
  sessionUser = null;
  offlineFallbackActive = false;
  bootstrapPromise = null;
  useSessionStore.getState().clearSession();
}

/**
 * Re-fetches /auth/me and refreshes the in-memory session + permission
 * snapshot without a full page reload. Called after role or permission
 * changes so the UI reflects the new access immediately (the backend
 * already enforces it per request).
 */
export async function refreshSessionContext(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise;
  if (accessToken && activeBusinessId) accessToken = null;
  return bootstrapSession();
}

/**
 * Signs the user out: best-effort backend call (revokes the refresh token
 * family), clears the in-memory session, and returns to the website sign-in.
 * Never throws — logout must succeed locally even if the network is down.
 */
export async function logout(): Promise<void> {
  try {
    await api.post("/auth/logout", null, { withCredentials: true });
  } catch {
    // Best-effort: the cookie will expire on its own if the call fails.
  }
  clearSession();
  try { localStorage.removeItem(OFFLINE_SESSION_KEY); } catch { /* local storage unavailable */ }
  if (window.ezposDesktop) return window.ezposDesktop.lock();
  window.location.href = storeRuntime ? "/?store-login" : `${WEBSITE_URL}/sign-in`;
}

function redirectToSignIn(reason?: string): never {
  if (window.ezposDesktop) {
    void window.ezposDesktop.lock();
    throw new Error("session_redirect: register");
  }
  // Offline fallback: the device cannot reach the network — mount with the
  // cached session instead of bouncing to the website sign-in.
  if (offlineFallbackActive || (!navigator.onLine && tryRestoreOfflineSession())) {
    throw new Error("offline_fallback_active");
  }
  const query = reason ? `?pos_error=${encodeURIComponent(reason)}` : "";
  window.location.href = storeRuntime ? "/?store-login" : `${WEBSITE_URL}/sign-in${query}`;
  // Reject instead of resolving: the app must not mount without a session
  // (it would fire every store call unauthenticated and re-trigger redirects).
  if(storeRuntime&&reason==="refresh_failed_network")throw new StoreNetworkRedirect("session_redirect: refresh_failed_network");
  throw new Error(`session_redirect: ${reason ?? "unknown"}`);
}

let resumeUntil=0;
export async function resumePreparedCounter(passphrase:string){
  if(!storeRuntime || accessToken)throw Error("Check store mode.");
  const data=await readResume(passphrase);
  const c=data.connection;
  // Only transport loss permits a prepared session. An HTTP denial or
  // recovery response is authoritative even if the browser reports offline.
  const result=await publicApi.get("/store/profile",{timeout:3500}).catch(error=>{
    if(!axios.isAxiosError(error)||error.response||error.code==="ERR_CANCELED")throw Error("Reconnect.");
    return null;
  });
  if(result)throw Error("Use connected sign-in.");
  bindTerminalScope(c.user,c.business,c.location,baseURL,true);
  if(currentTerminalId()!==data.station)throw Error("This counter changed.");
  const db=await import("../features/pos/offline/db.js");
  db.bindSessionScope(c.user,c.business);
  db.bindOutboxScope(c.location,data.station);
  await (await import("../features/pos/offline/continuity.js")).checkOfflineReady(c);
  offlineFallbackActive=true;
  resumeUntil=data.end;
  sessionUser={id:c.user,fullName:data.name};
  activeBusinessId=c.business;activeLocationId=c.location;
  useSessionStore.getState().setSession({user:sessionUser,businessId:c.business,businessMode:data.businessMode,
    roles:[],roleName:"Offline cashier",roleSlug:"cashier",
    permissions:data.permissions.filter(p=>["pos.view","pos.create_sale","products.view","inventory.view","taxes.view","customers.view","receipt_settings.view"].includes(p))});
  useSessionStore.getState().setLocationContext([data.branch],c.location);
  const {useOfflineStore}=await import("../features/pos/offline/offlineStore.js");
  useOfflineStore.setState({connection:{...c,expires:new Date(data.end).toISOString()},online:false,offlineMode:true,
    checkingFailed:true,checkedAt:null});
  await initializeOfflinePos(c.business);
}

async function loadSession(reconnecting = false): Promise<void> {
  if (tryRestoreOfflineSession() && activeBusinessId !== null) {
    await initializeOfflinePos(activeBusinessId);
    return;
  }
  // 1. New access token from the HttpOnly refresh cookie. A 401 here can
  //    also mean a concurrent caller just rotated the cookie (the winner's
  //    new cookie is already in the jar) — retry once before giving up.
  const attemptRefresh = () =>
    api.post<{ accessToken?: string }>("/auth/refresh", null, {
      withCredentials: true,timeout:6000,
    });
  let res = await attemptRefresh().catch((err) => err.response ?? null);
  if (res?.status === 401) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    res = await attemptRefresh().catch((err) => err.response ?? null);
  }
  if(res?.status===401||res?.status===403){
    forgetResume();
    try{localStorage.removeItem(OFFLINE_SESSION_KEY);}catch{/* no cache */}
  }
  if (res?.status === 429) {
    throw new SessionPaused(Number(res.headers?.["retry-after"]) || 60);
  }
  if (res?.headers?.["x-ezpos-runtime"] === "store") storeRuntime = true;
  accessToken = res?.data?.accessToken ?? null;
  if (accessToken === null || res?.status !== 200) {
    if (tryRestoreOfflineSession() && activeBusinessId !== null) {
      await initializeOfflinePos(activeBusinessId);
      return;
    }
    if (reconnecting && (!res || res.status >= 500)) {
      throw new OfflineReconnectError("The server is still unavailable.");
    }
    // The store runtime has a separate prepared-counter sign-in path when
    // unreachable. An unavailable cloud API says nothing about the cookie.
    if ((!res && !storeRuntime) || res?.status >= 500 || res?.status === 408 ||
        (res?.status === 200 && !accessToken)) {
      throw new SessionPaused(5);
    }
    redirectToSignIn(`refresh_failed_${res?.status ?? "network"}`);
  }

  // 2. Resolve the requested business against server-confirmed memberships.
  try {
    const me = await api.get<{
      user?: { id?: number; fullName?: string; email?: string };
      businesses?: {
        businessId: number;
        businessName?: string;
        mode?: BusinessMode;
        roleSlug?: string;
        roleName?: string;
        roles?: { id: number; name: string; slug: string }[];
        permissions?: string[];
      }[];
    }>("/auth/me", { timeout: 10_000 });
    if (!me.data?.user?.id || !Array.isArray(me.data.businesses)) throw new SessionPaused(5);
    const first = selectBusiness(me.data.businesses ?? [], requestedShop(me.data.user?.id));
    if (!first || (sessionUser?.id && me.data.user?.id !== sessionUser.id)) {
      window.location.replace(WEBSITE_URL + "/dashboard");
      throw new Error("session_redirect: choose_business");
    }
    try {
      sessionStorage.setItem(businessKey + me.data.user?.id, String(first.businessId));
    } catch { /* Explicit launches work without storage. */ }
    activeBusinessId = first?.businessId ?? null;
    sessionUser = {
      id: me.data.user?.id,
      fullName: me.data.user?.fullName,
      email: me.data.user?.email,
      roleSlug: first?.roleSlug,
      roleName: first?.roleName,
    };
    // Publish the permission snapshot for the UI (route guards, sidebar,
    // PermissionGuard). Authorization itself stays backend-enforced.
    useSessionStore.getState().setSession({
      user: {
        id: me.data.user?.id,
        fullName: me.data.user?.fullName,
        email: me.data.user?.email,
      },
      businessId: first.businessId,
      businessName: first.businessName ?? null,
      businessMode: first?.mode ?? null,
      roleSlug: first?.roleSlug ?? null,
      roleName: first?.roleName ?? null,
      roles: first?.roles ?? [],
      permissions: first?.permissions ?? [],
    });

    // 3. Location context: the server-verified list of accessible locations.
    //    The persisted selection is a convenience — the backend validates it
    //    on every request regardless.
    // A 401 here must not enter the normal retry interceptor: that would
    // await this very bootstrap promise and leave the UI stuck forever.
    const locsRes = await api.get<{ success: boolean; data: SessionLocation[] }>(
      "/accessible-locations", { timeout: 10_000, validateStatus: status => status === 401 ||
        status === 403 || (status >= 200 && status < 300) },
    );
    if (locsRes.status === 401) redirectToSignIn("locations_unauthorized");
    const locations = locsRes.status === 403 ? [] : locsRes.data?.data;
    if (!Array.isArray(locations)) throw new SessionPaused(5);
    const persisted = readPersistedLocation(me.data.user?.id, activeBusinessId);
    const persistedLocation = locations.find((l) => l.id === persisted);
    const defaultLocation =
      persistedLocation ??
      locations.find((l) => l.isDefault) ??
      locations[0];
    activeLocationId = defaultLocation?.id ?? null;
    useSessionStore
      .getState()
      .setLocationContext(locations, activeLocationId);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("session_redirect:")) throw err;
    const status = axios.isAxiosError(err) ? err.response?.status : "network";
    if (tryRestoreOfflineSession() && activeBusinessId !== null) {
      await initializeOfflinePos(activeBusinessId);
      return;
    }
    if (reconnecting && (typeof status !== "number" || status >= 500)) {
      throw new OfflineReconnectError("The server is still unavailable.");
    }
    if (typeof status !== "number" || status === 408 || status === 429 || status >= 500) {
      throw new SessionPaused(5);
    }
    redirectToSignIn(`me_failed_${status}`);
  }

  if(storeRuntime){
    resumeUntil=0;
    try{
    const old=localStorage.getItem("ezpos.prepared.identity");
    const next=[baseURL,sessionUser?.id,activeBusinessId,activeLocationId].join("/");
    if(old!==next)forgetResume();
    localStorage.setItem("ezpos.prepared.identity",next);
    }catch{forgetResume();}
  }
  // Snapshot for the offline fallback (Phase 3) — after everything resolved.
  if (!storeRuntime && !window.ezposDesktop) saveOfflineSessionSnapshot();

  // 4. Signed in but no business yet — the website dashboard is where
  //    businesses are created.
  if (activeBusinessId === null) {
    window.location.href = `${WEBSITE_URL}/dashboard`;
    throw new Error("session_redirect: no_active_business");
  }

  await initializeOfflinePos(activeBusinessId);
}

async function initializeOfflinePos(businessId: number): Promise<void> {
  const { bindOfflineSession } = await import(
    "../features/pos/offline/catalog.js"
  );
  const { useOfflineStore } = await import(
    "../features/pos/offline/offlineStore.js"
  );
  bindOfflineSession(getSessionUser()?.id ?? "anon", businessId);
  // Terminal binding (multi-terminal): resolve BEFORE cart restore so the
  // persisted cart scope matches the bound terminal.
  bindTerminalScope(getSessionUser()?.id ?? "anon", businessId, activeLocationId, baseURL, storeRuntime);
  const { bindOutboxScope } = await import("../features/pos/offline/db.js");
  bindOutboxScope(activeLocationId, currentTerminalId());
  if (window.ezposDesktop) {
    // A reachable LAN shop can take a payment even when Windows reports no WAN.
    // Disconnected workstation checkout stays disabled until grants are approved.
    useOfflineStore.setState({online:true, offlineMode:false, connection:null});
  } else useOfflineStore.getState().startWatchers();
  // Cart recovery (Module 1.5): restore a checkout interrupted by a
  // refresh/crash. After the offline scope is bound, before the first UI.
  const { restorePersistedCart } = await import(
    "../features/pos/stores/useCartStore.js"
  );
  await restorePersistedCart();
}

/** Restores the persisted location selection for this user/business pair. */
function readPersistedLocation(
  userId: number | undefined,
  businessId: number | null,
): number | null {
  try {
    const raw = localStorage.getItem(ACTIVE_LOCATION_KEY);
    if (raw === null) return null;
    const match = /^u(\d+)b(\d+)l(\d+)$/.exec(raw);
    if (!match) return null;
    if (Number(match[1]) !== userId || Number(match[2]) !== businessId) {
      return null;
    }
    return Number(match[3]);
  } catch {
    return null;
  }
}

/**
 * Re-fetches the accessible-locations list and refreshes the location
 * snapshot without a page reload — used after location create/edit/delete.
 * The active selection is kept when still accessible.
 */
export async function refreshLocationContext(): Promise<void> {
  try {
    const locsRes = await api.get<{ success: boolean; data: SessionLocation[] }>(
      "/accessible-locations",
    );
    const locations = locsRes.data.data ?? [];
    const stillThere = locations.find((l) => l.id === activeLocationId);
    if (!stillThere) {
      const fallback = locations.find((l) => l.isDefault) ?? locations[0];
      activeLocationId = fallback?.id ?? null;
    }
    useSessionStore.getState().setLocationContext(locations, activeLocationId);
  } catch {
    // Non-fatal: the current snapshot stays until the next bootstrap.
  }
}

/**
 * Restores the session exactly ONCE per page load.
 *
 * The refresh endpoint ROTATES the cookie: two concurrent calls presenting
 * the same cookie make the second one 401 (React StrictMode double-invokes
 * effects in dev). All callers therefore share one in-flight bootstrap, and
 * a completed bootstrap short-circuits.
 */
export function bootstrapSession(): Promise<void> {
  // A token can arrive before memberships and locations. Callers must wait
  // for the whole session even if the previous business is still in memory.
  if (bootstrapPromise) return bootstrapPromise;
  if(offlineFallbackActive&&storeRuntime&&resumeUntil){
    if(Date.now()>=resumeUntil){clearSession();redirectToSignIn("expired");}
    return Promise.resolve();
  }
  const reconnecting = offlineFallbackActive && navigator.onLine;
  if (offlineFallbackActive) {
    if (!navigator.onLine) return Promise.resolve();
    offlineFallbackActive = false;
  }
  if (accessToken && activeBusinessId) return Promise.resolve();
  const pending: Promise<void> = loadSession(reconnecting)
    .catch((err) => {
      if (err instanceof OfflineReconnectError) {
        accessToken = null;
        offlineFallbackActive = true;
      } else if (err instanceof SessionPaused) {
        // Keep the register identity and offline credentials, but require
        // the next online bootstrap to finish before using a new token.
        accessToken = null;
      } else if(err instanceof StoreNetworkRedirect){
        // An unreachable store must not erase the prepared operator on reload.
        resetMemory();
      } else {
        clearSession();
      }
      throw err;
    })
    .finally(() => {
      if (bootstrapPromise === pending) bootstrapPromise = null;
    });
  bootstrapPromise = pending;
  return pending;
}

api.interceptors.request.use((config) => {
  // A cookie refresh may change the register context. Never replay checkout
  // or printer and drawer commands using the replacement session's headers.
  if (config.method === "post" && /^\/(?:sales(?:\/card-checkout(?:\/.*)?)?|offline\/(?:sync|allocations)|hardware\/(?:print|commands))$/.test(config.url ?? "")) {
    const write = config as typeof config & { checkoutOwner?: string; drawerAllowed?: () => boolean };
    if (write.drawerAllowed && !write.drawerAllowed()) {
      throw new axios.AxiosError("Automatic drawer opening was disabled.", "ERR_CANCELED", config);
    }
    const owner = JSON.stringify([sessionUser?.id, activeBusinessId, activeLocationId, currentTerminalId(), baseURL]);
    if (write.checkoutOwner && write.checkoutOwner !== owner) {
      throw new axios.AxiosError("Register changed. Verify the original checkout.", "ERR_CANCELED", config);
    }
    write.checkoutOwner = owner;
  }
  if(storeRuntime&&offlineFallbackActive){
    if(Date.now()>=resumeUntil){clearSession();redirectToSignIn("expired");}
    // Never replay a cached identity into an unrelated server session.
    throw new axios.AxiosError("Offline counter","ERR_NETWORK",config);
  }
  if (accessToken) {
    config.headers.Authorization = `Bearer ${accessToken}`;
  }
  if (activeBusinessId !== null) {
    config.headers["X-Business-Id"] = String(activeBusinessId);
  }
  if (activeLocationId !== null && !config.headers.has("X-Location-Id")) {
    config.headers["X-Location-Id"] = String(activeLocationId);
  }
  // Multi-terminal Phase 1: attribute POS writes to the bound terminal.
  // The header is a claim — the backend re-validates the terminal per
  // request and rejects revoked/foreign ones with 403 TERMINAL_REVOKED.
  const terminalId = currentTerminalId();
  if (terminalId !== null) {
    config.headers["X-Terminal-Id"] = String(terminalId);
    config.withCredentials = true;
  }
  return config;
});

// WP-002: throttle for the SURFACE_NOT_ACTIVE session refresh (one per 15s
// at most) — see the response interceptor below.
let lastSurfaceRefreshAt = 0;

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const original = error.config ?? {};
    if (
      error.response?.status === 401 &&
      !original._retried &&
      !original.url?.includes("/auth/")
    ) {
      original._retried = true;
      // Deduplicated: this waits on the in-flight bootstrap instead of
      // starting a second refresh rotation with the same cookie.
      if (!bootstrapPromise && accessToken && original.headers?.Authorization === "Bearer " + accessToken) {
        accessToken = null;
      }
      await bootstrapSession();
      if (accessToken !== null && activeBusinessId !== null) {
        return api(original);
      }
      redirectToSignIn(
        `401_retry_${String(original.url ?? "?")}_token=${accessToken !== null}_biz=${activeBusinessId !== null}`,
      );
    }
    // WP-002: the operating model can flip while a POS tab sits open (the
    // owner switched it from the website). The next mode-gated call 403s
    // with SURFACE_NOT_ACTIVE — refresh the session snapshot (throttled, at
    // most once per 15s) so the sidebar/route guards converge without a
    // manual reload. The 403 itself still rejects to the caller.
    if (
      error.response?.status === 403 &&
      error.response?.data?.code === "SURFACE_NOT_ACTIVE"
    ) {
      const now = Date.now();
      if (now - lastSurfaceRefreshAt > 15_000) {
        lastSurfaceRefreshAt = now;
        void refreshSessionContext().catch(() => undefined);
      }
    }
    return Promise.reject(error);
  },
);

export default api;
