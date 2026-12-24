import type { BanglaQrSession, GatewaySessionInput } from "./provider.js";

interface InvoiceConfig {
  baseUrl: string;
  storeId: string;
  storePassword: string;
  refer: string;
}

// The Invoice API returns the native payment payload separately from the URL
// for its hosted payment page. Check the dynamic marker and amount before
// showing it. The customer's wallet validates the full Bangla QR payload.
function matchesAmount(payload: string, amount: number) {
  if (payload.length > 500 || /[\u0000-\u001f\u007f]/.test(payload)) return false;
  const characters = Array.from(payload);
  const fields = new Map<string, string>();
  for (let offset = 0; offset < characters.length;) {
    const tag = characters.slice(offset, offset + 2).join("");
    const lengthText = characters.slice(offset + 2, offset + 4).join("");
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lengthText) || fields.has(tag)) return false;
    const end = offset + 4 + Number(lengthText);
    if (end > characters.length) return false;
    fields.set(tag, characters.slice(offset + 4, end).join(""));
    offset = end;
  }
  const amountText = fields.get("54") ?? "";
  return fields.get("00") === "01" && fields.get("01") === "12"
    && fields.get("53") === "050" && fields.get("58") === "BD"
    && /^[0-9A-F]{4}$/i.test(fields.get("63") ?? "")
    && /^\d{1,8}(\.\d{1,2})?$/.test(amountText) && Number(amountText) === amount;
}

async function postInvoice(config: InvoiceConfig, path: string, fields: Record<string, string>) {
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...fields, store_id: config.storeId, store_passwd: config.storePassword, refer: config.refer,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`SSLCommerz Invoice API request failed (HTTP ${response.status}).`);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid SSLCommerz Invoice API response.");
  return body as Record<string, unknown>;
}

export class InvalidInvoiceCode extends Error {}

export async function createSslcommerzBanglaQr(config: InvoiceConfig, input: GatewaySessionInput): Promise<BanglaQrSession> {
  if (input.currency !== "BDT" || input.amount < 10 || input.amount > 500_000) {
    throw new Error("The Bangla QR invoice amount is outside the allowed BDT range.");
  }
  if (!input.customer.phone) throw new Error("SSLCommerz Bangla QR invoices require a customer or merchant contact phone.");
  const body = await postInvoice(config, "/gwprocess/v4/invoice.php", {
    total_amount: input.amount.toFixed(2),
    currency: input.currency,
    tran_id: input.tranId,
    acct_no: input.tranId,
    is_bangla_qr_enabled: "YES",
    is_sent_email: "no",
    is_sent_sms: "no",
    emi_option: "0",
    success_url: input.urls.success,
    fail_url: input.urls.fail,
    cancel_url: input.urls.cancel,
    ipn_url: input.ipnUrl,
    shipping_method: "NO",
    num_of_item: "1",
    product_name: input.description,
    product_category: "retail",
    product_profile: "general",
    cus_name: input.customer.name.slice(0, 50),
    cus_email: input.customer.email.slice(0, 50),
    cus_phone: input.customer.phone.slice(0, 20),
    cus_add1: "N/A", cus_city: "N/A", cus_postcode: "N/A", cus_country: "Bangladesh",
    value_a: input.tranId,
  });
  if (body.status !== "success" || body.invoice_refer !== config.refer
    || typeof body.invoice_id !== "string" || !/^[A-Za-z0-9_-]{1,50}$/.test(body.invoice_id)
    || typeof body.bangla_qr_code !== "string" || !matchesAmount(body.bangla_qr_code, input.amount)) {
    throw new InvalidInvoiceCode("SSLCommerz did not return a valid dynamic Bangla QR for this invoice.");
  }
  return { invoiceId: body.invoice_id, qrPayload: body.bangla_qr_code };
}

export async function lookupSslcommerzBanglaQr(config: InvoiceConfig, invoiceId: string, tranId: string) {
  const body = await postInvoice(config, "/validator/api/v4/", { action: "invoicePaymentStatus", invoice_id: invoiceId });
  if (body.APIConnect !== "DONE" || body.status !== "success" || body.invoice_id !== invoiceId || body.refer !== config.refer) return {};
  // FAILED documents provider-side invoice expiry. A local stock-hold
  // expiry alone must never be interpreted as a failed payment.
  if (body.payment_status === "FAILED") return { status: "failed" as const };
  if (body.payment_status !== "VALID" || !Array.isArray(body.transaction)) return {};
  const validations = new Set<string>();
  for (const entry of body.transaction) {
    if (entry?.tran_id === tranId && (entry.status === "VALID" || entry.status === "VALIDATED")
      && typeof entry.val_id === "string" && entry.val_id.length > 0 && entry.val_id.length <= 200) {
      validations.add(entry.val_id);
    }
  }
  if (validations.size !== 1) return {};
  const [validationId] = validations;
  return validationId ? { validationId } : {};
}
