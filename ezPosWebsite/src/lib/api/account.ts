"use client";
import {channelRequest} from "./channel-request";

/**
 * Account- and business-scoped API calls for the customer portal and
 * onboarding. Business-scoped requests carry the X-Business-Id header —
 * the backend treats it as a selector and verifies membership server-side.
 */
import {
  API_BASE,
  getAccessToken,
  sendPortalRequest,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/auth";

interface ApiResult<T> {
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
    res=businessId&&path.endsWith("/mode") ? await channelRequest(path,businessId,rest,headers,token) : await sendPortalRequest(()=>fetch(API_BASE+path,{...rest,headers,signal:rest.signal??AbortSignal.timeout(20000)}),rest.method,headers,token);
  } catch {
    return {
      ok: false,
      status: 0,
      message: SERVER_UNREACHABLE_MESSAGE,
    };
  }
  const body = (await res.json().catch(() => null)) as
    (T & { success?: boolean; message?: string }) | null;
  if (res.ok && (body?.success === false || (!body && res.status !== 204)))
    return {
      ok: false,
      status: res.status,
      message:
        body?.message ??
        "Could not confirm the result. Refresh before trying again.",
    };
  const message =
    res.status === 0
      ? SERVER_UNREACHABLE_MESSAGE
      : (body?.message ??
        (res.ok ? "Done." : "Something went wrong. Please try again."));
  if (!res.ok) {
    // Error envelopes carry no data — never pass the { success, message }
    // object through as data (same crash class as the integrations centers).
    return { ok: false, status: res.status, message, data: undefined };
  }
  return { ok: res.ok, status: res.status, message, data: body ?? undefined };
}

export interface UpdateBusinessInput {
  name?: string;
  phone?: string;
  address?: string;
  businessType?: string;
  country?: string;
  currency?: string;
  timezone?: string;
  mode?: "physical_only" | "online_only" | "omnichannel";
}

export interface BusinessDetailPayload {
  business: {
    id: number;
    name: string;
    slug: string;
    phone?: string | null;
    address?: string | null;
    businessType?: string | null;
    currency?: string;
    status: string;
    mode: "physical_only" | "online_only" | "omnichannel";
    subscription: {
      status: string;
      accessMode: "full" | "read_only";
      trial: boolean;
      currentPeriodEnd: string | null;
    };
    roleSlug: string;
  };
}

export async function fetchBusiness(
  businessId: number,
): Promise<ApiResult<BusinessDetailPayload>> {
  const result = await request<BusinessDetailPayload>(
    `/api/businesses/${businessId}`,
    {
      method: "GET",
      businessId,
    },
  );
  if (result.ok && result.data?.business?.id !== businessId)
    return {
      ok: false,
      status: result.status,
      message: "Business details could not be confirmed.",
    };
  return result;
}

export async function deleteBusiness(
  businessId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/businesses/${businessId}`, {
    method: "DELETE",
    businessId,
  });
}

export async function updateBusiness(
  businessId: number,
  input: UpdateBusinessInput,
): Promise<ApiResult<unknown>> {
  return request(`/api/businesses/${businessId}`, {
    method: "PUT",
    businessId,
    body: JSON.stringify(input),
  });
}

export type BusinessMode = "physical_only" | "online_only" | "omnichannel";

/**
 * Save the reviewed mode with the current business revision.
 */
export async function updateBusinessMode(
  businessId: number,
  mode: BusinessMode,
  revision: string,
  devicesSynced = false,
): Promise<ApiResult<BusinessDetailPayload>> {
  return request<BusinessDetailPayload>(`/api/businesses/${businessId}/mode`, {
    method: "PATCH",
    businessId,
    body: JSON.stringify({ mode, revision, devicesSynced }),
  });
}

export interface BusinessOperationsSnapshot {
  channels: ChannelAccess;
  mode: BusinessMode;
  subscription: {
    status: string;
    accessMode: "full" | "read_only";
    trial: boolean;
  };
  counts: {
    activeLocations: number;
    activeRegisters: number;
    connectedChannels: number;
    hostedStorefronts: number;
    activeStaff: number;
    products: number;
  };
  readiness: {
    stockSourceReady: boolean;
    registerReady: boolean;
    onlineChannelConnected: boolean;
    hostedStorefrontCreated: boolean;
    catalogReady: boolean;
  };
}

export interface BusinessOperationsPayload {
  operations: BusinessOperationsSnapshot;
}

export async function fetchBusinessOperations(
  businessId: number,
): Promise<ApiResult<BusinessOperationsPayload>> {
  return request<BusinessOperationsPayload>(
    `/api/businesses/${businessId}/operations`,
    { method: "GET", businessId },
  );
}

export async function createLocation(
  businessId: number,
  input: { name: string; address?: string },
): Promise<ApiResult<{ id: number }>> {
  return request("/api/locations", {
    method: "POST",
    businessId,
    body: JSON.stringify(input),
  });
}

export interface SubscriptionPayload {
  subscription: {
    status: string;
    accessMode: "full" | "read_only";
    trial: boolean;
    currentPeriodEnd: string | null;
    graceEndsAt?: string | null;
  };
  plan: {
    id: number;
    name: string;
    slug: string;
    limits: Record<string, number> | null;
    features: Record<string, boolean> | null;
  } | null;
  usage: { users: number; locations: number; products: number };
  events?: {
    id: number;
    eventType: string;
    fromStatus: string | null;
    toStatus: string | null;
    actorType: string;
    createdAt: string;
  }[];
}

export async function fetchSubscription(
  businessId: number,
): Promise<ApiResult<SubscriptionPayload>> {
  const result = await request<SubscriptionPayload>(
    `/api/businesses/${businessId}/subscription`,
    { method: "GET", businessId },
  );
  const sub = result.data?.subscription;
  if (
    result.ok &&
    (!sub ||
      typeof sub.status !== "string" ||
      !["full", "read_only"].includes(sub.accessMode) ||
      typeof sub.trial !== "boolean")
  )
    return {
      ok: false,
      status: result.status,
      message: "Subscription unavailable.",
    };
  return result;
}

export async function resendVerificationEmail(): Promise<
  ApiResult<{
    success: boolean;
    delivery?: "accepted" | "unavailable" | "verified";
  }>
> {
  return request("/api/auth/resend-verification", { method: "POST" });
}

export async function verifyEmailToken(
  token: string,
): Promise<ApiResult<unknown>> {
  return request(`/api/auth/verify-email?token=${encodeURIComponent(token)}`, {
    method: "GET",
  });
}

export async function forgotPassword(
  email: string,
): Promise<ApiResult<unknown>> {
  return request("/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export async function resetPassword(
  token: string,
  password: string,
): Promise<ApiResult<unknown>> {
  return request("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ token, password }),
  });
}

export type AccessReason = "permission" | "subscription" | "mode" | "plan" | "limit" | "location" | "paused" | null;
export interface ChannelAccess {
  businessId:number;
  verifiedAt:string;
  plan:string|null;
  canReview:boolean;
  manageWoo:boolean;
  manageKeys:boolean;
  sharedKeys?:boolean;
  keySites?:{id:number;name:string}[];
  webhookSummary?:{active:number;failed:number;delivered:number;issues:number};
  webhookAccess?: string[];
  webhookSites?: {id:number;name:string}[];
  quotas:Record<"woo"|"hosted"|"webhooks",{used:number;max:number|null}>;
  blocked:Record<"mode"|"woo"|"keys"|"hosted"|"webhooks"|"sync",AccessReason>;
  sources:{id:number;name:string;type:string;isDefault:boolean}[];
  impact:{
    mode:BusinessMode;name:string;revision:string;lastApiUse:string|null;
    stores:{id:number;name:string;status:string}[];
    hosted:{id:number;name:string;status:string}[];
    keys:number;hooks:number;shifts:number;carts:number;allocations:number;conflicts:number;
    terminals:number;orders:number;holds:number;unpaid:number;sources:number;registers:number;
  };
}
