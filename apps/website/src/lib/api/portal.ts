"use client";
import {
  subscriptionPlansArraySchema,
  type SubscriptionPlan,
} from "@/lib/validations/subscription-plan";

/**
 * Customer-portal API client: subscription management, billing, account
 * settings, and support tickets. Business-scoped calls carry the verified
 * membership via X-Business-Id; the backend re-checks active membership on every
 * request. Billing endpoints stay reachable in read-only mode by design.
 */
import {
  API_BASE,
  getAccessToken,
  sendPortalRequest,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/auth";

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
    const send = () => fetch(`${API_BASE}${path}`, {
      ...rest,
      headers,
      signal: rest.signal ?? AbortSignal.timeout(20000),
    });
    res = businessId === undefined
      ? await send()
      : await sendPortalRequest(send, rest.method, headers, token);
  } catch {
    return { ok: false, status: 0, message: SERVER_UNREACHABLE_MESSAGE };
  }
  const body = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  // Two response shapes exist: `{ success, message?, data }` (most endpoints)
  // and field-style payloads (`{ success, subscription, plan, usage, events }`)
  // or raw arrays (the public plan catalog). Unwrap the former so callers
  // always receive the inner data.
  if (res.ok && (body?.success === false || (!body && res.status !== 204)))
    return {
      ok: false,
      status: res.status,
      message:
        typeof body?.message === "string"
          ? body.message
          : "Could not confirm the result. Refresh before trying again.",
    };
  let data: unknown = body;
  let message: string;
  if (body && typeof body === "object" && "success" in body && "data" in body) {
    data = body.data;
    message =
      res.status === 0
        ? SERVER_UNREACHABLE_MESSAGE
        : ((body.message as string | undefined) ??
          (res.ok ? "Done." : "Something went wrong. Please try again."));
  } else {
    message =
      res.status === 0
        ? SERVER_UNREACHABLE_MESSAGE
        : res.ok
          ? "Done."
          : typeof body?.message === "string"
            ? body.message
            : "Something went wrong. Please try again.";
  }
  return {
    ok: res.ok,
    status: res.status,
    message,
    // Never hand an error envelope back as data: gated endpoints (403) omit
    // the data key, so 'data' would otherwise be the whole error object —
    // which crashed .map() calls in the UI.
    data: (res.ok ? (data ?? undefined) : undefined) as
      | (T & {
          message?: string;
        })
      | undefined,
  };
}

// ---------------------------------------------------------------------------
// Subscription
// ---------------------------------------------------------------------------

export interface OpenSubscription {
  id: number;
  planId: number;
  status:
    "trialing" | "active" | "past_due" | "suspended" | "expired" | "canceled";
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  pendingPlanId: number | null;
  planName: string;
  planSlug: string;
  planPrice: number;
  planInterval: "monthly" | "yearly";
}

export interface ChangePlanOutcome {
  outcome: "upgraded" | "scheduled" | "trial_plan_changed";
  subscription: OpenSubscription;
  invoice: { id: number; invoiceNumber: string; total: number } | null;
}

export async function fetchOpenSubscription(
  businessId: number,
): Promise<ApiResult<OpenSubscription | null>> {
  return request("/api/businesses/" + businessId + "/subscription/open", {
    method: "GET",
    businessId,
  });
}

export async function changePlan(
  businessId: number,
  planId: number,
  quote?: Pick<PublicPlan, "price" | "currency" | "interval">,
): Promise<ApiResult<ChangePlanOutcome>> {
  return request(
    "/api/businesses/" + businessId + "/subscription/change-plan",
    {
      method: "POST",
      businessId,
      body: JSON.stringify({ planId, quote }),
    },
  );
}

export async function cancelSubscription(
  businessId: number,
  immediate = false,
): Promise<ApiResult<{ outcome: "canceled" | "cancellation_scheduled" }>> {
  return request("/api/businesses/" + businessId + "/subscription/cancel", {
    method: "POST",
    businessId,
    body: JSON.stringify({ immediate }),
  });
}

export async function reactivateSubscription(
  businessId: number,
): Promise<ApiResult<unknown>> {
  return request("/api/businesses/" + businessId + "/subscription/reactivate", {
    method: "POST",
    businessId,
  });
}

export async function renewSubscription(
  businessId: number,
): Promise<ApiResult<OpenSubscription>> {
  return request("/api/businesses/" + businessId + "/subscription/renew", {
    method: "POST",
    businessId,
  });
}

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

export interface InvoiceSummary {
  id: number;
  invoiceNumber: string;
  status: string;
  total: number;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  issuedAt: string;
  dueAt: string | null;
  paidAt: string | null;
}

export interface InvoiceDetail extends InvoiceSummary {
  subtotal: number;
  discount: number;
  vatAmount: number;
  planName: string | null;
  subscriptionStatus: string | null;
}

export interface PaymentSummary {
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
}

// Treat partial history as unavailable. A malformed amount must not render
// as zero, confirm a payment, or crash either of the billing views.
function checkedHistory<T extends InvoiceSummary | PaymentSummary>(
  result: ApiResult<T[]>,
  amount: (row: T) => number,
): ApiResult<T[]> {
  if (!result.ok) return result;
  if (
    !Array.isArray(result.data) ||
    !result.data.every(
      (row) =>
        row &&
        Number.isSafeInteger(row.id) &&
        row.id > 0 &&
        typeof row.currency === "string" &&
        row.currency.length > 0 &&
        typeof row.status === "string" &&
        row.status.length > 0 &&
        Number.isFinite(amount(row)),
    )
  )
    return {
      ok: false,
      status: result.status,
      message: "Billing history is incomplete.",
    };
  return result;
}

export async function fetchInvoices(
  businessId: number,
): Promise<ApiResult<InvoiceSummary[]>> {
  return checkedHistory(
    await request<InvoiceSummary[]>(
      "/api/businesses/" + businessId + "/invoices",
      { method: "GET", businessId },
    ),
    (row) => row.total,
  );
}

export async function fetchInvoice(
  businessId: number,
  invoiceId: number,
): Promise<ApiResult<InvoiceDetail>> {
  return request(`/api/businesses/${businessId}/invoices/${invoiceId}`, {
    method: "GET",
    businessId,
  });
}

export async function fetchPayments(
  businessId: number,
): Promise<ApiResult<PaymentSummary[]>> {
  return checkedHistory(
    await request<PaymentSummary[]>(
      "/api/businesses/" + businessId + "/payments",
      { method: "GET", businessId },
    ),
    (row) => row.amount,
  );
}

// ---------------------------------------------------------------------------
// Payments (Phase 5)
// ---------------------------------------------------------------------------

export interface InitiatedPayment {
  paymentId: number;
  idempotencyKey: string;
  amount: number;
  currency: string;
  gatewayUrl: string;
}

/** Restrict redirects to the merchant environment shown before checkout. */
export function checkoutDestination(
  invoice: Pick<InvoiceSummary, "total" | "currency" | "status">,
  session: InitiatedPayment,
  mode: "sandbox" | "live" = "sandbox",
) {
  if (
    invoice.status !== "pending" ||
    session.amount !== invoice.total ||
    session.currency !== invoice.currency ||
    !Number.isSafeInteger(session.paymentId) ||
    session.paymentId <= 0
  )
    return null;
  try {
    const url = new URL(session.gatewayUrl);
    if (
      url.username ||
      url.password ||
      url.protocol !== "https:" ||
      url.port ||
      url.hostname !== (mode === "sandbox" ? "sandbox.sslcommerz.com" : "securepay.sslcommerz.com")
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Creates a gateway checkout session for a pending invoice. */
export async function initiatePayment(
  businessId: number,
  invoiceId: number,
): Promise<ApiResult<InitiatedPayment>> {
  return request("/api/businesses/" + businessId + "/payments/initiate", {
    method: "POST",
    businessId,
    body: JSON.stringify({ invoiceId }),
  });
}

export interface PaymentVerificationOutcome {
  subscriptionEffect?: "activated" | "renewed" | "unchanged";
  verified: boolean;
  alreadyVerified: boolean;
  paymentId: number;
  invoiceId: number | null;
  invoiceStatus: string | null;
  subscriptionStatus: string | null;
  reason?: string;
}

/**
 * Server-side verification after the gateway success redirect — the
 * backend validates val_id against the gateway; the redirect itself
 * proves nothing.
 */
export async function verifyPayment(
  businessId: number,
  paymentId: number,
  valId: string,
): Promise<ApiResult<PaymentVerificationOutcome>> {
  const result = await request<PaymentVerificationOutcome>(
    `/api/businesses/${businessId}/payments/${paymentId}/verify`,
    {
      method: "POST",
      businessId,
      body: JSON.stringify({ valId }),
    },
  );
  const outcome = result.data;
  if (
    result.ok &&
    (!outcome ||
      outcome.paymentId !== paymentId ||
      typeof outcome.verified !== "boolean" ||
      typeof outcome.alreadyVerified !== "boolean")
  )
    return {
      ok: false,
      status: result.status,
      message:
        "Payment details could not be confirmed. Review billing before retrying.",
    };
  return result;
}

export async function reportPaymentOutcome(
  businessId: number,
  paymentId: number,
  outcome: "failed" | "canceled",
): Promise<ApiResult<unknown>> {
  return request(
    `/api/businesses/${businessId}/payments/${paymentId}/outcome`,
    { method: "POST", businessId, body: JSON.stringify({ outcome }) },
  );
}

// ---------------------------------------------------------------------------
// Public plan catalog (for the change-plan grid)
// ---------------------------------------------------------------------------

export type PublicPlan = SubscriptionPlan;
export async function fetchPublicPlans(): Promise<ApiResult<PublicPlan[]>> {
  const result = await request<unknown>("/api/subscription-plans", {
    method: "GET",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  const parsed = subscriptionPlansArraySchema.safeParse(result.data);
  if (!parsed.success)
    return {
      ok: false,
      status: result.status,
      message: result.ok ? "Plan catalog unavailable." : result.message,
    };
  return { ...result, data: parsed.data };
}

// ---------------------------------------------------------------------------
// Account settings
// ---------------------------------------------------------------------------

export async function updateProfile(input: {
  fullName?: string;
  phone?: string;
}): Promise<ApiResult<unknown>> {
  return request("/api/auth/me", {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<ApiResult<unknown>> {
  return request("/api/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

// ---------------------------------------------------------------------------
// Support tickets
// ---------------------------------------------------------------------------

export interface TicketSummary {
  id: number;
  subject: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface TicketMessage {
  id: number;
  authorType: string;
  body: string;
  createdAt: string;
}

export interface TicketDetail {
  id: number;
  subject: string;
  status: string;
  createdAt: string;
  messages: TicketMessage[];
}

export async function fetchTickets(): Promise<ApiResult<TicketSummary[]>> {
  return request("/api/support/tickets", { method: "GET" });
}

export async function createTicket(input: {
  subject: string;
  message: string;
  businessId?: number | null;
}): Promise<ApiResult<TicketSummary>> {
  return request("/api/support/tickets", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function fetchTicket(
  ticketId: number,
): Promise<ApiResult<TicketDetail>> {
  return request(`/api/support/tickets/${ticketId}`, { method: "GET" });
}

export async function replyToTicket(
  ticketId: number,
  body: string,
): Promise<ApiResult<TicketMessage>> {
  return request(`/api/support/tickets/${ticketId}/messages`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}
