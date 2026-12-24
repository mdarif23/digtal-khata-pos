"use client";
import { channelRequest } from "./channel-request";

/**
 * Customer-portal client for WooCommerce integrations (Phase 9.3).
 * Credentials are write-only — no endpoint ever returns them.
 */
import { API_BASE, getAccessToken, sendPortalRequest, SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/auth";

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  message: string;
  data?: T;
}

async function request<T>(
  path: string,
  init: RequestInit & { businessId?: number } = {},
): Promise<ApiResult<T>> {
  const { businessId, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("Content-Type", "application/json");
  const token = getAccessToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (businessId !== undefined) {
    headers.set("X-Business-Id", String(businessId));
  }
  let res: Response;
  try {
    res =
      businessId && rest.method !== "GET"
        ? await channelRequest(path, businessId, rest, headers, token)
        : await sendPortalRequest(
            () =>
              fetch(API_BASE + path, {
                ...rest,
                headers,
                signal: rest.signal ?? AbortSignal.timeout(20000),
              }),
            rest.method,
            headers,
            token,
          );
  } catch {
    return { ok: false, status: 0, message: SERVER_UNREACHABLE_MESSAGE };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !res.ok ||
    body?.success !== true ||
    (rest.method === "GET" &&
      (path.split("?")[0].endsWith("/policy")
        ? !Array.isArray((body.data as StorePolicy)?.catalog)
        : path.endsWith("/queue")
          ? !Array.isArray((body.data as SyncQueue)?.jobs) ||
            !(body.data as SyncQueue)?.counts ||
            !Array.isArray((body.data as SyncQueue)?.reviews)
          : path.endsWith("/health")
            ? !Array.isArray((body.data as StoreHealth)?.checks)
            : !Array.isArray(body.data)))
  ) {
    return {
      ok: false,
      status: res.status,
      message:
        typeof body?.message === "string" && !res.ok
          ? body.message
          : "Could not confirm the result. Refresh before trying again.",
    };
  }
  return {
    ok: true,
    status: res.status,
    message: typeof body.message === "string" ? body.message : "Done.",
    data: body.data as T,
  };
}

export interface Integration {
  trend?: { day: string; ok: number; failed: number }[];
  incidents?: { id: number; kind: string; at: string }[];
  operations?: { queued: number; running: number; delayed: number; failed: number; orders: number };
  changes?: { id: number; action: string; actor: number | null; at: string }[] | null;
  nightly?: {
    day: string;
    currentCycle?: boolean;
    status: string;
    summary: {
      issues?: number;
      remoteOrders?: number;
      checkedVariants?: number;
      gatewayChecks?: number;
      counts?: Record<string, number>;
      examples?: { problem: string; id: number }[];
    };
  } | null;
  id: number;
  platform: string;
  locationId: number | null;
  lastProblem: string | null;
  name: string;
  storeUrl: string | null;
  status: string;
  deliveryVerified?: boolean;
  verificationPending?: boolean;
  lastSyncAt: string | null;
  createdAt: string;
}

export interface SyncLog {
  id: number;
  jobType: string;
  direction: string;
  entityType: string | null;
  entityId: number | null;
  status: string;
  message: string | null;
  createdAt: string;
}

export async function fetchIntegrations(businessId: number): Promise<ApiResult<Integration[]>> {
  return request(`/api/businesses/${businessId}/integrations`, {
    method: "GET",
    businessId,
  });
}

export async function connectWoocommerce(
  businessId: number,
  input: {
    name: string;
    storeUrl: string;
    locationId: number;
    consumerKey: string;
    consumerSecret: string;
  },
): Promise<ApiResult<{ integrationId: number }>> {
  return request(`/api/businesses/${businessId}/integrations/woocommerce/connect`, {
    method: "POST",
    businessId,
    body: JSON.stringify(input),
  });
}

export async function disconnectIntegration(
  businessId: number,
  integrationId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/businesses/${businessId}/integrations/${integrationId}/disconnect`, {
    method: "POST",
    businessId,
  });
}

export async function syncProducts(
  businessId: number,
  integrationId: number,
): Promise<ApiResult<{ pushed: number }>> {
  return request(`/api/businesses/${businessId}/integrations/${integrationId}/sync-products`, {
    method: "POST",
    businessId,
  });
}

export async function syncStock(
  businessId: number,
  integrationId: number,
): Promise<ApiResult<{ pushed: number }>> {
  return request(`/api/businesses/${businessId}/integrations/${integrationId}/sync-stock`, {
    method: "POST",
    businessId,
  });
}

export async function fetchSyncLogs(
  businessId: number,
  integrationId: number,
): Promise<ApiResult<SyncLog[]>> {
  return request(`/api/businesses/${businessId}/integrations/${integrationId}/logs`, {
    method: "GET",
    businessId,
  });
}

// ---------------------------------------------------------------------------
// Storefront API keys (Phase 9.2) — for custom websites hitting the
// /api/v1/storefront public API. The secret key is returned ONCE at creation.
// ---------------------------------------------------------------------------

export interface StorefrontKey {
  id: number;
  name: string;
  publishableKey: string;
  allowedDomains?: string[] | null;
  scopes: string[];
  environment: string;
  sandboxOnly?: boolean;
  integrationId?: number | null;
  requestCount: number;
  minuteLimit?: number;
  minuteHits?: number;
  resetsAt?: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  suspendedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export async function fetchStorefrontKeys(businessId: number): Promise<ApiResult<StorefrontKey[]>> {
  return request(`/api/businesses/${businessId}/storefront/keys`, {
    method: "GET",
    businessId,
  });
}

export async function createStorefrontKey(
  businessId: number,
  input: {
    name: string;
    scopes: string[];
    acknowledgeLiveData?: true;
    sandboxOnly?: boolean;
    integrationId?: number;
    newSiteLocationId?: number;
    expiresInDays?: number;
    allowedDomains?: string[];
  },
): Promise<ApiResult<{ id: number; publishableKey: string; secretKey: string }>> {
  return request(`/api/businesses/${businessId}/storefront/keys`, {
    method: "POST",
    businessId,
    body: JSON.stringify(input),
  });
}

export async function resumeStorefrontKey(businessId: number, keyId: number) {
  return request("/api/businesses/" + businessId + "/storefront/keys/" + keyId + "/resume", {
    method: "POST",
    businessId,
    body: JSON.stringify({ acknowledgeLiveData: true }),
  });
}

export async function revokeStorefrontKey(
  businessId: number,
  keyId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/businesses/${businessId}/storefront/keys/${keyId}/revoke`, {
    method: "POST",
    businessId,
  });
}

export function resetSandbox(businessId: number, id: number) {
  return request("/api/businesses/" + businessId + "/storefront/keys/" + id + "/reset", {
    businessId,
    method: "POST",
  });
}
export interface WebsiteCheckout {
  zones?: { area: string; fee: number; freeFrom: number | null; days: number }[];
  returnOrigin: string | null;
  branches: number[];
  deliveryFee: number;
  freeFrom: number | null;
  taxPercent: number;
  promotion: { code: string; percent: number; until: string } | null;
}
export type MerchantAccountStatus = {
  mode: "live" | "sandbox";
  state: "missing" | "disabled" | "incompatible" | "configured";
  simulated: boolean;
  callbackReady: boolean;
};
export function recoverPayment(businessId: number, site: number, orderId: number) {
  return request<{ state: "paid" | "recorded" | "review" }>(
    "/api/businesses/" + businessId + "/integrations/" + site + "/recover-payment",
    { businessId, method: "POST", body: JSON.stringify({ orderId }) },
  );
}
export function createMerchantAccount(
  businessId: number,
  site: number,
  mode: MerchantAccountStatus["mode"],
  storeId: string,
  storePassword: string,
) {
  return request<MerchantAccountStatus>(
    "/api/businesses/" + businessId + "/integrations/" + site + "/merchant-account",
    {
      businessId,
      method: "POST",
      body: JSON.stringify({ mode, storeId, storePassword, acknowledgeBusinessAccount: true }),
    },
  );
}
export interface SyncQueue {
  counts: { queued: number; running: number; completed: number; failed: number; delayed: number };
  jobs: {
    id: number;
    kind: string;
    status: string;
    attempts: number;
    nextAttemptAt: string;
    updatedAt: string;
    retryable: boolean;
  }[];
  reviews: { id: number; name: string }[];
  checkedAt: string;
}
export function queueStatus(businessId: number, id: number) {
  return request<SyncQueue>("/api/businesses/" + businessId + "/integrations/" + id + "/queue", {
    businessId,
    method: "GET",
    cache: "no-store",
  });
}
export function retryTask(businessId: number, id: number, job: number) {
  return request("/api/businesses/" + businessId + "/integrations/" + id + "/queue/" + job + "/retry", {
    businessId,
    method: "POST",
  });
}
export type StoreHealth = { checkedAt: string; checks: { key: string; ok: boolean }[] };
export function checkStore(businessId: number, id: number) {
  return request<StoreHealth>("/api/businesses/" + businessId + "/integrations/" + id + "/health", {
    businessId,
    method: "GET",
    cache: "no-store",
  });
}

export interface StorePolicy {
  categories?: boolean;
  merchant?: MerchantAccountStatus;
  checkout?: WebsiteCheckout;
  customerProfiles?: boolean;
  updatePrices?: boolean;
  revision: number;
  buffer: number;
  priceMode: "base" | "channel";
  currency: "BDT";
  productIds: number[] | null;
  locationId: number;
  nextProduct?: number | null;
  catalog: {
    id: number;
    name: string;
    matched: boolean;
    skus?: string;
    unsupported?: boolean;
    stage?: string;
  }[];
}
export function getPolicy(businessId: number, id: number, q = "", after = 0) {
  const query = q || after ? "?" + new URLSearchParams({ q, after: String(after) }).toString() : "";
  return request<StorePolicy>(
    "/api/businesses/" + businessId + "/integrations/" + id + "/policy" + query,
    {
      businessId,
      method: "GET",
    },
  );
}
export function savePolicy(
  businessId: number,
  id: number,
  {
    revision,
    buffer,
    priceMode,
    currency,
    productIds,
    customerProfiles,
    categories,
    updatePrices,
    checkout,
  }: StorePolicy,
) {
  return request("/api/businesses/" + businessId + "/integrations/" + id + "/policy", {
    businessId,
    method: "PUT",
    body: JSON.stringify({
      revision,
      buffer,
      priceMode,
      currency,
      productIds,
      customerProfiles,
      categories,
      updatePrices,
      checkout,
    }),
  });
}
