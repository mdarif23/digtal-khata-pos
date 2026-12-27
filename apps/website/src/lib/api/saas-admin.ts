"use client";

/**
 * SaaS-admin API client. Every call requires a platform-admin token; the
 * backend re-verifies the role on every request.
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
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  const token = getAccessToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let res: Response;
  try {
    res = await sendPortalRequest(
      () => fetch(`${API_BASE}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(15_000) }),
      init.method, headers, token,
    );
  } catch {
    return { ok: false, status: 0, message: SERVER_UNREACHABLE_MESSAGE };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  // A proxy timeout can leave a 200 status with an incomplete response.
  // A trial grant or extension must be confirmed before reporting success.
  const changesSubscription = init.method === "POST" && (path.endsWith("/grant-trial") || path.includes("/subscriptions/"));
  if (res.ok && ((!body && res.status !== 204) || (changesSubscription && body?.success !== true))) {
    return {
      ok: false,
      status: res.status,
      message: typeof body?.message === "string"
        ? body.message
        : "Could not confirm the result. Refresh before trying again.",
    };
  }
  // Unwrap `{ success, message?, data }` envelopes; field-style and raw-array
  // payloads pass through unchanged.
  let data: unknown = body;
  let message: string;
  if (body && typeof body === "object" && "success" in body && "data" in body) {
    data = body.data;
    message =
      res.status === 0
        ? SERVER_UNREACHABLE_MESSAGE
        : ((body.message as string | undefined) ??
          (res.ok ? "Done." : "Something went wrong. Please try again."));
  } else if (res.status >= 400 && res.status < 500 && body?.success === false &&
      typeof body.message === "string" && body.message.trim()) {
    // Validation, missing-plan and conflict responses may omit data.
    message = body.message;
  } else {
    message =
      res.status === 0
        ? SERVER_UNREACHABLE_MESSAGE
        : res.ok
          ? "Done."
          : "Something went wrong. Please try again.";
  }
  if (!res.ok || body?.success === false) return { ok: false, status: res.status, message };
  if (changesSubscription) {
    window.dispatchEvent(new Event("ezpos:subscription-changed"));
  }
  return {
    ok: res.ok,
    status: res.status,
    message,
    data: (data ?? undefined) as (T & { message?: string }) | undefined,
  };
}

export interface SaasOverview {
  media: {businessId:number;name:string;bytes:number;assets:number;processing:number;unused:number;failed:number;recent:number;quota:number|null}[];
  businesses: number;
  customers: number;
  subscriptions: {
    active: number;
    trialing: number;
    pastDue: number;
    suspended: number;
    canceled: number;
    expired: number;
  };
  mrr: number;
  arr: number;
  revenue: { collected: number; pending: number; failedPayments: number };
  newBusinesses30d: number;
  trialConversionPct: number | null;
  churn30dPct: number | null;
  revenueByMonth: { month: string; total: number }[];
  revenueByPlan: { plan: string; total: number }[];
}

export interface AdminBusiness {
  id: number;
  name: string;
  slug: string;
  status: string;
  /** Operating model (physical_only | online_only | omnichannel). */
  mode: string;
  /** Free-form trade label set during onboarding. */
  businessType: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  createdAt: string | null;
  subscriptionStatus: string | null;
  planName: string | null;
  userCount: number;
  locationCount: number;
}

export interface AdminSubscription {
  id: number;
  superseded?: boolean;
  businessId: number;
  businessName: string;
  status: string;
  planName: string;
  planPrice: number;
  planInterval: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  pendingPlanId: number | null;
}

export interface AdminPayment {
  businessId: number;
  merchantReference: string | null;
  invoiceStatus: string | null;
  id: number;
  amount: number;
  currency: string;
  status: string;
  provider: string | null;
  providerReference: string | null;
  failureReason: string | null;
  paidAt: string | null;
  createdAt: string | null;
  invoiceNumber: string | null;
  businessName: string;
}

export interface AdminInvoice {
  id: number;
  invoiceNumber: string;
  status: string;
  total: number;
  currency: string;
  issuedAt: string;
  paidAt: string | null;
  businessName: string;
}

export interface AdminTicket {
  id: number;
  subject: string;
  status: string;
  source: string;
  name: string;
  email: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface AdminTicketDetail {
  id: number;
  subject: string;
  status: string;
  name: string;
  email: string;
  source: string;
  createdAt: string;
  messages: { id: number; authorType: string; body: string; createdAt: string }[];
}

export async function fetchOverview(): Promise<ApiResult<SaasOverview>> {
  return request("/api/saas/overview", { method: "GET" });
}

export interface AdminAuditLog {
  id: number;
  action: string;
  entityType: string;
  entityId: number | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  adminUserId: number;
  adminEmail: string;
  adminName: string | null;
}

export async function fetchAuditLogs(params?: {
  limit?: number;
}): Promise<ApiResult<AdminAuditLog[]>> {
  const qs = params?.limit ? `?limit=${params.limit}` : "";
  return request(`/api/saas/audit-logs${qs}`, { method: "GET" });
}

export async function fetchBusinesses(params?: {
  search?: string;
}): Promise<ApiResult<AdminBusiness[]>> {
  const qs = params?.search ? `?search=${encodeURIComponent(params.search)}` : "";
  return request(`/api/saas/businesses${qs}`, { method: "GET" });
}

export async function setBusinessStatus(
  businessId: number,
  status: "active" | "suspended",
  reason?: string,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/businesses/${businessId}/status`, {
    method: "POST",
    body: JSON.stringify({ status, reason }),
  });
}

export async function fetchSubscriptions(params?: {
  status?: string;
}): Promise<ApiResult<AdminSubscription[]>> {
  const qs = params?.status ? `?status=${encodeURIComponent(params.status)}` : "";
  return request(`/api/saas/subscriptions${qs}`, { method: "GET" });
}

export async function adminChangePlan(
  subscriptionId: number,
  planId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/subscriptions/${subscriptionId}/change-plan`, {
    method: "POST",
    body: JSON.stringify({ planId }),
  });
}

export async function adminExtend(
  subscriptionId: number,
  days: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/subscriptions/${subscriptionId}/extend`, {
    method: "POST",
    body: JSON.stringify({ days }),
  });
}

export async function adminGrantTrial(
  businessId: number,
  days: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/businesses/${businessId}/grant-trial`, {
    method: "POST",
    body: JSON.stringify({ days }),
  });
}

export async function adminSubscriptionAction(
  subscriptionId: number,
  action: "suspend" | "reactivate" | "cancel",
  reason?: string,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/subscriptions/${subscriptionId}/${action}`, {
    method: "POST",
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export async function fetchAdminPayments(params?: {
  status?: string;
}): Promise<ApiResult<AdminPayment[]>> {
  const qs = params?.status ? `?status=${encodeURIComponent(params.status)}` : "";
  return request(`/api/saas/payments${qs}`, { method: "GET" });
}

export async function fetchAdminInvoices(): Promise<ApiResult<AdminInvoice[]>> {
  return request("/api/saas/invoices", { method: "GET" });
}

export function reviewPayment(paymentId: number, action: "approve" | "reject" | "recheck") {
  return request<{status: string}>("/api/saas/payments/" + paymentId + "/review", {
    method: "POST", body: JSON.stringify({action}),
  });
}

export async function fetchAdminTickets(params?: {
  status?: string;
}): Promise<ApiResult<AdminTicket[]>> {
  const qs = params?.status ? `?status=${encodeURIComponent(params.status)}` : "";
  return request(`/api/saas/support/tickets${qs}`, { method: "GET" });
}

export async function fetchAdminTicket(
  ticketId: number,
): Promise<ApiResult<AdminTicketDetail>> {
  return request(`/api/saas/support/tickets/${ticketId}`, { method: "GET" });
}

export async function adminReplyTicket(
  ticketId: number,
  body: string,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/support/tickets/${ticketId}/reply`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

export async function adminSetTicketStatus(
  ticketId: number,
  status: "open" | "pending" | "resolved" | "closed",
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/support/tickets/${ticketId}/status`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

// Plan management reuses the Phase 2 endpoints.
export interface AdminPlan {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  interval: "monthly" | "yearly";
  price: number;
  currency: string;
  limits: Record<string, number> | null;
  features: Record<string, boolean> | null;
  isPopular: boolean;
  isActive: boolean;
  sortOrder: number;
}

export async function fetchAllPlans(): Promise<ApiResult<AdminPlan[]>> {
  return request("/api/saas/plans", { method: "GET" });
}

export async function createPlan(input: {
  name: string;
  interval: "monthly" | "yearly";
  price: number;
  description?: string;
}): Promise<ApiResult<AdminPlan>> {
  return request("/api/saas/plans", { method: "POST", body: JSON.stringify(input) });
}

export async function updatePlan(
  planId: number,
  input: {
    price?: number;
    isActive?: boolean;
    isPopular?: boolean;
    description?: string;
    limits?: Record<string, number>;
    features?: Record<string, boolean>;
  },
): Promise<ApiResult<AdminPlan>> {
  return request(`/api/saas/plans/${planId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/**
 * Feature flags and usage limits a plan can carry, in display order. The
 * backend enforces every flag/limit server-side; this metadata drives the
 * Plans-page editor.
 */
export const PLAN_FEATURE_FLAGS: { key: string; label: string }[] = [
  { key: "mediaLibrary", label: "Browse product media library" },
  { key: "mediaEditing", label: "Edit product photos" },
  { key: "multiLocation", label: "Multi-location stock & transfers" },
  { key: "advancedReports", label: "Advanced reports (profit, tax)" },
  { key: "exports", label: "Data exports" },
  { key: "purchaseManagement", label: "Purchase management" },
  { key: "storefrontApi", label: "Storefront API keys" },
  { key: "woocommerceIntegration", label: "WooCommerce integration" },
  { key: "customStorefront", label: "Custom storefront" },
  { key: "advancedWebhooks", label: "Advanced webhooks" },
  { key: "hostedStorefront", label: "Hosted storefront" },
  { key: "storefrontCustomDomains", label: "Storefront custom domains" },
  { key: "premiumThemes", label: "Premium themes" },
  { key: "storefrontAnalytics", label: "Storefront analytics" },
];

export const PLAN_LIMIT_FIELDS: { key: string; label: string }[] = [
  { key: "maxUsers", label: "Max users" },
  { key: "maxLocations", label: "Max locations" },
  { key: "maxTerminals", label: "Max active POS terminals" },
  { key: "maxProducts", label: "Max products" },
  { key: "maxConnectedStores", label: "Max connected stores" },
  { key: "maxWebhookEndpoints", label: "Max webhook endpoints" },
  { key: "maxStorefronts", label: "Max storefronts" },
  { key: "maxCustomDomains", label: "Max custom domains" },
  { key: "maxProductImages", label: "Images per product" },
  { key: "maxVariantImages", label: "Images per variant" },
  { key: "maxMediaFileMb", label: "Image size (MB)" },
  { key: "maxMediaBatch", label: "Files per selection" },
  { key: "maxMediaStorageMb", label: "Media storage (MB)" },
];

// ---------------------------------------------------------------------------
// Hosted storefronts (stage 6) — audited admin mutations live backend-side
// ---------------------------------------------------------------------------

export interface AdminStorefront {
  id: number;
  name: string;
  subdomain: string;
  status: string;
  themeId: string;
  businessId: number;
  businessName: string;
  businessStatus: string;
  publishedAt: string | null;
  createdAt: string;
  domainCount: number;
}

export interface AdminStorefrontDetail extends AdminStorefront {
  analyticsEnabled: boolean;
  shopperAccountsEnabled: boolean;
  suspendedAt: string | null;
  domains: Array<{
    id: number;
    kind: string;
    domain: string;
    status: string;
    sslStatus: string;
    isPrimary: boolean;
    lastError: string | null;
    createdAt: string;
  }>;
  media: { files: number; bytes: number };
  shoppers: number;
}

export async function fetchAdminStorefronts(
  search?: string,
): Promise<ApiResult<AdminStorefront[]>> {
  const query = search ? `?search=${encodeURIComponent(search)}` : "";
  return request(`/api/saas/storefronts${query}`, { method: "GET" });
}

export async function fetchAdminStorefront(
  storefrontId: number,
): Promise<ApiResult<AdminStorefrontDetail>> {
  return request(`/api/saas/storefronts/${storefrontId}`, { method: "GET" });
}

export async function suspendAdminStorefront(
  storefrontId: number,
  reason?: string,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/storefronts/${storefrontId}/suspend`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export async function reactivateAdminStorefront(
  storefrontId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/saas/storefronts/${storefrontId}/reactivate`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}
