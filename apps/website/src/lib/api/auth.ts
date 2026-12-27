"use client";

/**
 * Browser-side auth client for the ezPos backend.
 *
 * Security model:
 * - The access token lives in MEMORY ONLY (never localStorage/sessionStorage,
 *   never cookies accessible to JS).
 * - The refresh token stays in an HttpOnly cookie managed by the backend
 *   (path=/api/auth) and is attached automatically by the browser because
 *   every request sends credentials.
 * - On a 401 the client silently refreshes once and retries; a failed
 *   refresh clears the session.
 */

export interface SessionUser {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  platformRole: string;
  emailVerified: boolean;
}

export interface BusinessMembership {
  businessId: number;
  businessName: string;
  businessSlug: string;
  /** Operating model (physical_only | online_only | omnichannel). */
  mode: "physical_only" | "online_only" | "omnichannel";
  roleSlug: string;
  roleName: string;
  subscription: {
    status: string;
    accessMode: "full" | "read_only";
    trial: boolean;
    currentPeriodEnd: string | null;
  };
}

export interface MeResponse {
  user: SessionUser;
  businesses: BusinessMembership[];
}

export const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3000";

let accessToken: string | null = null;
let refreshPromise: Promise<boolean> | null = null;
let resumeAt = 0;
export function refreshDelay() {
  return Math.max(0, resumeAt - Date.now());
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function clearAccessToken(): void {
  accessToken = null;
  resumeAt = 0;
}

/** Shown whenever the backend cannot be reached at all (server down, wrong URL). */
export const SERVER_UNREACHABLE_MESSAGE =
  "We couldn’t reach ezPos. Check your connection and try again.";

/**
 * Auth calls must never hang forever: a half-open keep-alive socket (e.g.
 * the backend was restarted) would otherwise leave the app stuck on a
 * loading screen with no way to recover. 10s is far above a healthy
 * round-trip and far below a user's patience.
 */
const AUTH_FETCH_TIMEOUT_MS = 10_000;

async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T | null }> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers,
      credentials: "include",
      signal: AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS),
    });
  } catch {
    if (init.method && init.method !== "GET") return { status: 0, body: null };
    // Network-level failure (backend down, CORS, DNS, timeout) — never an
    // HTTP error. One short retry absorbs dev-mode backend restarts (tsx
    // watch refuses connections for a second or two while reloading).
    await new Promise((resolve) => setTimeout(resolve, 700));
    try {
      res = await fetch(`${API_BASE}${path}`, {
        ...init,
        headers,
        credentials: "include",
        signal: AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS),
      });
    } catch {
      return { status: 0, body: null };
    }
  }
  const body = (await res.json().catch(() => null)) as T | null;
  return { status: res.status, body };
}

/** Silent refresh using the HttpOnly cookie. Concurrent callers share one request. */
export async function refreshSession(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;
  if (refreshDelay()) return false;
  refreshPromise = (async () => {
    const before = accessToken;
    const attempt = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/auth/refresh?optional=1`, {
          method: "POST",
          credentials: "include",
          signal: AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS),
        });
        if (res.status === 429) {
          resumeAt = Date.now() + (Number(res.headers.get("Retry-After")) || 60) * 1000;
        }
        if (res.status === 204 || res.status === 401 || res.status === 403) return null;
        if (!res.ok) throw new Error("Session unavailable");
        const body = (await res.json()) as { accessToken?: string };
        if (!body.accessToken) throw new Error("Incomplete session");
        return body.accessToken;
      } catch {
        if (!refreshDelay()) resumeAt = Date.now() + 5000;
        return undefined;
      }
    };
    const token = await attempt();
    if (token === undefined) return false;
    // A login can finish while the initial refresh is in flight.
    if (accessToken === before) accessToken = token;
    return Boolean(accessToken);
  })();
  const result = await refreshPromise;
  refreshPromise = null;
  return result;
}

/** Share the existing refresh lock. A write with an uncertain result must never be replayed. */
export async function sendPortalRequest(
  send: () => Promise<Response>,
  method: string | undefined,
  headers: Headers,
  token: string | null,
): Promise<Response> {
  const response = await send();
  if (response.status !== 401 || method !== "GET") return response;
  if (getAccessToken() === token && !(await refreshSession())) return response;
  const renewed = getAccessToken();
  if (!renewed) return response;
  headers.set("Authorization", "Bearer " + renewed);
  return send();
}

export async function signUp(input: {
  fullName: string;
  email: string;
  password: string;
  phone?: string;
}): Promise<{ ok: boolean; status: number; message: string }> {
  const { status, body } = await request<{
    success?: boolean;
    message?: string;
  }>("/api/auth/register", { method: "POST", body: JSON.stringify(input) });
  const message =
    status === 0
      ? SERVER_UNREACHABLE_MESSAGE
      : (body?.message ??
        (status === 201 && body?.success === true
          ? "Account created."
          : "Unable to create the account right now."));
  return { ok: status === 201 && body?.success === true, status, message };
}

export async function signIn(input: {
  email: string;
  password: string;
}): Promise<{ ok: boolean; status: number; message: string }> {
  const { status, body } = await request<{
    accessToken?: string;
    message?: string;
  }>("/api/auth/login", { method: "POST", body: JSON.stringify(input) });
  if (status === 200 && body?.accessToken) {
    resumeAt = 0;
    accessToken = body.accessToken;
    return { ok: true, status, message: "Signed in." };
  }
  const message =
    status === 0
      ? SERVER_UNREACHABLE_MESSAGE
      : (body?.message ?? "Unable to sign in right now. Please try again.");
  return { ok: false, status, message };
}

export async function signOut(): Promise<void> {
  try {
    // Best effort: if the server is unreachable the session is still cleared
    // locally below — signing out must never fail from the UI's perspective.
    await request("/api/auth/logout", { method: "POST" });
  } finally {
    accessToken = null;
  }
}

/** null means access ended. undefined means the server could not verify it yet. */
export async function fetchMe(): Promise<MeResponse | null | undefined> {
  let { status, body } = await request<MeResponse>("/api/auth/me");
  if (status === 401) {
    const refreshed = await refreshSession();
    if (!refreshed) return refreshDelay() ? undefined : null;
    ({ status, body } = await request<MeResponse>("/api/auth/me"));
  }
  if (status === 401 || status === 403) return null;
  if (status !== 200 || !body?.user || !Array.isArray(body.businesses)) return undefined;
  return body;
}

export async function createBusiness(input: {
  name: string;
  phone?: string;
  /** Operating model chosen at signup — never permanent, switchable later. */
  mode?: "physical_only" | "online_only" | "omnichannel";
}): Promise<{
  ok: boolean;
  status: number;
  message: string;
  businessId?: number;
  trialStarted?: boolean;
}> {
  const { status, body } = await request<{
    success?: boolean;
    message?: string;
    business?: { id: number };
    subscription?: { status: string; trial: boolean };
  }>("/api/businesses", { method: "POST", body: JSON.stringify(input) });
  const message =
    status === 0
      ? SERVER_UNREACHABLE_MESSAGE
      : (body?.message ?? "Unable to create the business right now.");
  const id = body?.business?.id;
  const ok =
    status === 201 &&
    body?.success !== false &&
    typeof id === "number" &&
    Number.isSafeInteger(id) &&
    id > 0;
  return {
    ok,
    status,
    message,
    businessId: ok ? id : undefined,
    trialStarted:
      ok &&
      body?.subscription?.status === "trialing" &&
      body.subscription.trial === true,
  };
}
