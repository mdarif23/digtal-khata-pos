"use client";
import { channelRequest } from "./channel-request";

/**
 * Customer-portal client for outbound webhook management (Phase 9.4).
 */
import { API_BASE, sendPortalRequest, getAccessToken, SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/auth";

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
  if (res.ok && (body?.success !== true || (rest.method === "GET" && !Array.isArray(body.data))))
    return { ok: false, status: res.status, message: "Unable to verify webhook data." };
  let data: unknown = body;
  let message: string;
  if (body && typeof body === "object" && "success" in body && "data" in body) {
    data = body.data;
    message =
      res.status === 0
        ? SERVER_UNREACHABLE_MESSAGE
        : ((body.message as string | undefined) ?? (res.ok ? "Done." : "Something went wrong."));
  } else {
    message =
      res.status === 0
        ? SERVER_UNREACHABLE_MESSAGE
        : ((body?.message as string | undefined) ?? (res.ok ? "Done." : "Something went wrong."));
  }
  return {
    ok: res.ok,
    status: res.status,
    message,
    // Never hand an error envelope back as data: gated endpoints (403) and
    // other failures omit the data key, so 'data' would otherwise be the
    // whole { success, message } object — which crashed .map() calls in the
    // UI. Failures carry NO data; the message above explains why.
    data: (res.ok ? (data ?? undefined) : undefined) as (T & { message?: string }) | undefined,
  };
}

export interface WebhookEndpoint {
  incident: string | null;
  staged: boolean;
  ready: boolean;
  retireAt: string | null;
  name?: string;
  description?: string;
  revision: number;
  locationId?: number | null;
  environment: string;
  keyVersion: number;
  verifiedAt?: string | null;
  counts: { delivered: number; pending: number; failed: number; last: string | null };
  integrationId?: number | null;
  id: number;
  url: string;
  events: string[];
  status: string;
  createdAt: string;
}

export interface WebhookDelivery {
  eventId: string;
  test: boolean;
  sending: boolean;
  redacted: boolean;
  duration: number | null;
  orderId: string | null;
  replayCount: number;
  nextAttemptAt: string;
  deliveredAt: string | null;
  id: number;
  event: string;
  status: string;
  attempts: number;
  responseStatus: number | null;
  lastError: string | null;
  createdAt: string;
}

export async function fetchWebhookEndpoints(
  businessId: number,
  archived = false,
): Promise<ApiResult<WebhookEndpoint[]>> {
  return request(`/api/businesses/${businessId}/webhooks` + (archived ? "?archived=1" : ""), {
    method: "GET",
    businessId,
  });
}

export function hookGet<T>(businessId: number, path: string) {
  return request<T>("/api/businesses/" + businessId + "/webhooks" + path, { method: "GET", businessId });
}
export function hookPost<T = unknown>(businessId: number, path: string, body: unknown = {}) {
  return request<T>("/api/businesses/" + businessId + "/webhooks" + path, {
    method: "POST",
    businessId,
    body: JSON.stringify(body),
  });
}
export async function createWebhookEndpoint(
  businessId: number,
  input: { url: string; events: string[]; integrationId?: number },
): Promise<ApiResult<{ id: number; secret: string }>> {
  return request(`/api/businesses/${businessId}/webhooks`, {
    method: "POST",
    businessId,
    body: JSON.stringify(input),
  });
}

export async function deleteWebhookEndpoint(
  businessId: number,
  endpointId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/businesses/${businessId}/webhooks/${endpointId}`, {
    method: "DELETE",
    businessId,
  });
}

export async function fetchWebhookDeliveries(
  businessId: number,
  endpointId: number,
  before?: number,
): Promise<ApiResult<WebhookDelivery[]>> {
  return request(
    `/api/businesses/${businessId}/webhooks/${endpointId}/deliveries` +
      (before ? "?before=" + before : ""),
    { method: "GET", businessId },
  );
}

export function replayDelivery(businessId: number, endpointId: number, id: number) {
  return request(
    "/api/businesses/" + businessId + "/webhooks/" + endpointId + "/deliveries/" + id + "/replay",
    { method: "POST", businessId },
  );
}
export async function resumeWebhookEndpoint(businessId: number, id: number) {
  return request("/api/businesses/" + businessId + "/webhooks/" + id + "/resume", {
    method: "POST",
    businessId,
  });
}

export async function testWebhookEndpoint(
  businessId: number,
  endpointId: number,
): Promise<ApiResult<unknown>> {
  return request(`/api/businesses/${businessId}/webhooks/${endpointId}/test`, {
    method: "POST",
    businessId,
  });
}
