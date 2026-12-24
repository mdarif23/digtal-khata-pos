import { env } from "../../config/env.js";
import { createSslcommerzBanglaQr, lookupSslcommerzBanglaQr } from "./sslcommerzBanglaQr.js";
import type {
  GatewaySession,
  GatewaySessionInput,
  PaymentProvider,
  VerificationInput,
  VerificationResult,
} from "./provider.js";

/**
 * SSLCommerz payment provider (session-based checkout + server-side
 * validation). No official Node SDK exists — a small direct HTTPS client
 * keeps the provider self-contained.
 *
 * Security model:
 * - Session init happens server-side with the store credentials; the browser
 *   only ever receives the GatewayPageURL.
 * - Activation NEVER happens because of a redirect. Every payment is
 *   verified server-side against the validator API using val_id — via the
 *   IPN callback and/or the verify endpoint after the success redirect.
 * - Amounts reported by the gateway are compared against the server-stored
 *   amount before anything is marked paid.
 */

export interface SslcommerzCredentials {
  storeId: string;
  storePassword: string;
  sandbox: boolean;
  invoiceRefer?: string | undefined;
}

function baseUrl(sandbox: boolean): string {
  return sandbox
    ? "https://sandbox.sslcommerz.com"
    : "https://securepay.sslcommerz.com";
}

function assertConfigured(creds: SslcommerzCredentials): void {
  if (!creds.storeId || !creds.storePassword) {
    throw new Error(
      "SSLCommerz requires a store id and password (payment provider config).",
    );
  }
}

interface InitResponse {
  status?: string;
  failedreason?: string;
  GatewayPageURL?: string;
  sessionkey?: string;
}

interface ValidationResponse {
  status?: string;
  tran_id?: string;
  val_id?: string;
  amount?: string | number;
  currency?: string;
  card_type?: string;
}

/**
 * Builds a provider bound to one merchant's credentials. The platform-level
 * subscription gateway uses the env-config singleton below; sale payments
 * construct one per business from payment_provider_configs.
 */
export function sslcommerzProviderFor(
  creds: SslcommerzCredentials,
): PaymentProvider {
  const invoice = creds.storeId && creds.storePassword && creds.invoiceRefer && creds.invoiceRefer.length <= 30 ? {
    baseUrl: baseUrl(creds.sandbox), storeId: creds.storeId, storePassword: creds.storePassword, refer: creds.invoiceRefer,
  } : null;
  return {
    name: "sslcommerz",
    supportsRefund: true,
    ...(invoice ? {
      initiateBanglaQr: (input: GatewaySessionInput) => createSslcommerzBanglaQr(invoice, input),
      lookupBanglaQr: (invoiceId: string, tranId: string) => lookupSslcommerzBanglaQr(invoice, invoiceId, tranId),
    } : {}),

    async initiateSession(input: GatewaySessionInput): Promise<GatewaySession> {
      assertConfigured(creds);
      const form = new URLSearchParams({
        store_id: creds.storeId,
        store_passwd: creds.storePassword,
        total_amount: input.amount.toFixed(2),
        currency: input.currency,
        tran_id: input.tranId,
        success_url: input.urls.success,
        fail_url: input.urls.fail,
        cancel_url: input.urls.cancel,
        ipn_url: input.ipnUrl,
        shipping_method: "No",
        product_name: input.description.slice(0, 250),
        product_category: "Software",
        product_profile: "general",
        cus_name: input.customer.name.slice(0, 250),
        cus_email: input.customer.email,
        ...(input.customer.phone
          ? { cus_phone: input.customer.phone.slice(0, 50) }
          : { cus_phone: "N/A" }),
        cus_add1: "N/A",
        cus_city: "N/A",
        cus_country: "Bangladesh",
        value_a: input.tranId,
      });
      if (input.cardOnly) {
        form.set("multi_card_name", "mastercard,visacard,amexcard");
      }

      const response = await fetch(
        `${baseUrl(creds.sandbox)}/gwprocess/v4/api.php`,
        {
          method: "POST", redirect: "error",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
          signal: AbortSignal.timeout(15_000),
        },
      );
      const body = (await response
        .json()
        .catch(() => null)) as InitResponse | null;
      const page = typeof body?.GatewayPageURL === "string" ? URL.parse(body.GatewayPageURL) : null;
      if (!response.ok || body?.status !== "SUCCESS" || !page ||
          page.origin !== baseUrl(creds.sandbox) || page.username || page.password ||
          (body.sessionkey !== undefined && (typeof body.sessionkey !== "string" || !body.sessionkey.trim()))) {
        throw new Error(
          `SSLCommerz session init failed (HTTP ${response.status}).`,
        );
      }
      return {
        gatewayUrl: page.href,
        sessionId: body.sessionkey ?? "",
      };
    },

    async verifyPayment(
      input: VerificationInput,
    ): Promise<VerificationResult> {
      assertConfigured(creds);
      const url = new URL(
        `${baseUrl(creds.sandbox)}/validator/api/validationserverAPI.php`,
      );
      url.searchParams.set("val_id", input.valId);
      url.searchParams.set("store_id", creds.storeId);
      url.searchParams.set("store_passwd", creds.storePassword);
      url.searchParams.set("format", "json");

      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
      const body = (response.ok ? await response.json().catch(() => null) : null) as
        | ValidationResponse
        | ValidationResponse[]
        | null;
      // The validator returns an object for a single val_id (an array only
      // for batch requests).
      const result = Array.isArray(body) ? (body.length === 1 ? body[0] : null) : body;
      if (!result) {
        return {
          valid: false,
          status: "UNREACHABLE",
          amount: null,
          currency: null,
          transactionId: null,
          raw: {},
        };
      }
      const amount = typeof result.amount === "number" || (typeof result.amount === "string" && /^\d+(?:\.\d{1,2})?$/.test(result.amount))
        ? Number(result.amount) : NaN;
      const valid = result.val_id === input.valId && !!input.valId.trim() &&
        typeof result.tran_id === "string" && !!result.tran_id.trim() &&
        typeof result.currency === "string" && /^[A-Z]{3}$/.test(result.currency) &&
        Number.isFinite(amount) && amount > 0 && Number.isSafeInteger(Math.round(amount * 100)) &&
        Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6 &&
        ["VALIDATED", "VALID", "COMPLETED"].includes(result.status ?? "");
      return {
        valid,
        status: result.status ?? "UNKNOWN",
        amount: Number.isFinite(amount) ? amount : null,
        currency: result.currency ?? null,
        transactionId: result.val_id ?? null,
        raw: result as Record<string, unknown>,
      };
    },

    async lookupPayment(tranId) {
      assertConfigured(creds);
      const url = new URL(`${baseUrl(creds.sandbox)}/validator/api/merchantTransIDvalidationAPI.php`);
      url.search = new URLSearchParams({
        tran_id: tranId, store_id: creds.storeId, store_passwd: creds.storePassword, format: "json",
      }).toString();
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (!response.ok) return {};
      const result = await response.json().catch(() => null) as { APIConnect?: string; element?: ValidationResponse[] };
      if (!result || result.APIConnect !== "DONE" || !Array.isArray(result.element)) return {};
      const transactions = result.element.filter((entry) => entry?.tran_id === tranId);
      if (transactions.length !== 1) return {};
      const valid = transactions.filter((entry) => entry.status === "VALID" || entry.status === "VALIDATED");
      if (valid.length === 1 && typeof valid[0]?.val_id === "string" && valid[0].val_id.trim()) return { validationId: valid[0].val_id };
      if (transactions.length === 1) {
        if (transactions[0]?.status === "FAILED") return { status: "failed" };
        if (transactions[0]?.status === "CANCEL" || transactions[0]?.status === "CANCELLED") {
          return { status: "cancelled" };
        }
      }
      return {};
    },

    /**
     * SSLCommerz Merchant Refund API (documented public API):
     * POST /validator/api/merchantRefundAPI.php with store credentials,
     * bank_tran_id (our stored provider transaction id), refund_amount and
     * refund_remarks. The response carries a refund_ref (reference id) and
     * status; only ACCEPTED-ish statuses count as accepted.
     */
    async refundPayment(input) {
      assertConfigured(creds);
      const form = new URLSearchParams({
        store_id: creds.storeId,
        store_passwd: creds.storePassword,
        refund_amount: input.amount.toFixed(2),
        refund_remarks: (input.reason ?? "ezPos refund").slice(0, 255),
        bank_tran_id: input.transactionId,
      });
      const response = await fetch(
        `${baseUrl(creds.sandbox)}/validator/api/merchantRefundAPI.php`,
        {
          method: "POST", redirect: "error",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
          signal: AbortSignal.timeout(15_000),
        },
      );
      const body = (await response.json().catch(() => null)) as
        | { status?: string; refund_ref?: string; bank_tran_id?: unknown; refund_amount?: unknown }
        | null;
      const status = response.ok && typeof body?.status === "string" ? body.status : "UNREACHABLE";
      // An ambiguous provider result must remain reviewable. Never complete
      // a different bank transaction or a partial amount under this request.
      const amount = body?.refund_amount;
      const reference = body?.refund_ref;
      const accepted = ["success", "refunded", "processing", "Validation-Created"].includes(status) &&
        typeof reference === "string" && /^[!-~]{1,120}$/.test(reference) &&
        (body?.bank_tran_id === undefined || body.bank_tran_id === input.transactionId) &&
        (amount === undefined || ((typeof amount === "number" ||
          (typeof amount === "string" && /^\d+(?:\.\d{1,2})?$/.test(amount))) && Number(amount) === input.amount));
      return {
        accepted,
        refundId: accepted ? reference : null,
        status,
        raw: (body ?? {}) as Record<string, unknown>,
      };
    },
  };
}

/** Platform-level subscription gateway, configured via environment. */
export const sslcommerzProvider: PaymentProvider = sslcommerzProviderFor({
  storeId: env.sslcommerzStoreId,
  storePassword: env.sslcommerzStorePassword,
  sandbox: env.sslcommerzSandbox,
});
