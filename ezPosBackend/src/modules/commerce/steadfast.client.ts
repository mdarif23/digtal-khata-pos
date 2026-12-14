import { z } from "zod";

const API = "https://portal.packzy.com/api/v1";
export const STEADFAST_TRACKING_PAGE = "https://steadfast.com.bd/tracking";

export const steadfastCredentialsSchema = z.object({
  apiKey: z.string().trim().regex(/^[!-~]{1,512}$/),
  secretKey: z.string().trim().regex(/^[!-~]{1,512}$/),
});
export type SteadfastCredentials = z.infer<typeof steadfastCredentialsSchema>;
type Booking = { invoice: string; recipient_name: string; recipient_phone: string; recipient_address: string; cod_amount: number; note?: string };

const status = z.string().regex(/^[a-z0-9_]{1,64}$/);
const webhookStatus = z.string().trim().toLowerCase().transform((value) => value.replace(/[ -]+/g, "_")).pipe(status);
const consignmentId = z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String), z.string().regex(/^[1-9]\d{0,38}$/)]);
const trackingCode = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
const consignment = z.object({
  invoice: z.string(),
  consignment_id: consignmentId,
  tracking_code: trackingCode,
  cod_amount: z.union([z.number().finite().nonnegative(), z.string().regex(/^\d+(?:\.\d{1,2})?$/)]).optional(),
  status: status.optional(),
});
const bookingResponse = z.object({ status: z.literal(200), consignment });
const trackingResponse = z.object({
  status: z.literal(200), delivery_status: webhookStatus,
  invoice: z.string().optional(), consignment_id: consignmentId.optional(),
});
const returnResponse = trackingResponse.extend({ return_status: webhookStatus.nullish() });

const dhakaTimestamp = z.iso.datetime({ local: true, precision: 0 });
const timestampWithOffset = z.iso.datetime({ offset: true });
export const steadfastWebhookSchema = z.object({
  notification_type: status.optional(),
  consignment_id: consignmentId,
  invoice: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  status: webhookStatus.nullish(),
  return_status: webhookStatus.nullish(),
  tracking_code: trackingCode.nullish(),
  tracking_message: z.string().trim().max(500).nullish(),
  updated_at: z.string().trim().transform((value) => value.replace(" ", "T"))
    .pipe(z.union([timestampWithOffset, dhakaTimestamp]))
    // Steadfast's timezone-less timestamps use Bangladesh standard time.
    .transform((value) => new Date(timestampWithOffset.safeParse(value).success ? value : `${value}+06:00`)),
});

export function steadfastReturnStatus(value: string | null | undefined) {
  if (!value) return null;
  const normalized = value.replace("_proccessing", "_processing");
  return /^(?:partial_delivered|cancelled)_return_(?:processing|rider_assigned|received)$/.test(normalized)
    ? normalized : null;
}

async function request(credentials: SteadfastCredentials, path: string, options: RequestInit = {}, timeoutMs = 10_000) {
  return fetch(`${API}/${path}`, {
    ...options, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "application/json", "Content-Type": "application/json", "Api-Key": credentials.apiKey, "Secret-Key": credentials.secretKey },
  });
}

export async function bookSteadfast(credentials: SteadfastCredentials, booking: Booking) {
  const response = await request(credentials, "create_order", { method: "POST", body: JSON.stringify(booking) });
  if (response.status === 401 || response.status === 403) return { kind: "rejected" } as const;
  const payload: unknown = await response.json().catch(() => null);
  const parsed = bookingResponse.safeParse(payload);
  if (response.ok && parsed.success && parsed.data.consignment.invoice === booking.invoice) {
    const echoed = parsed.data.consignment.cod_amount;
    if (echoed !== undefined && Number(echoed) !== booking.cod_amount) return { kind: "review" } as const;
    return { kind: "booked", data: parsed.data.consignment } as const;
  }
  // An invoice conflict can mean an earlier booking succeeded. Only clear the
  // attempt for explicit recipient/COD validation failures or denied credentials.
  const rejection = z.object({ errors: z.record(z.string(), z.unknown()) }).safeParse(payload);
  if ((response.status === 400 || response.status === 422) && rejection.success) {
    const fields = Object.keys(rejection.data.errors);
    if (fields.length && fields.every((field) => ["recipient_name", "recipient_phone", "recipient_address", "cod_amount", "note"].includes(field))) {
      return { kind: "rejected" } as const;
    }
  }
  return { kind: "review" } as const;
}

export async function checkSteadfast(credentials: SteadfastCredentials, reference: { consignmentId: string | null; invoice: string }) {
  const path = reference.consignmentId ? `status_by_cid/${encodeURIComponent(reference.consignmentId)}`
    : `status_by_invoice/${encodeURIComponent(reference.invoice)}`;
  const response = await request(credentials, path);
  if (response.status === 404) return null;
  const parsed = trackingResponse.safeParse(await response.json());
  if (!response.ok || !parsed.success ||
      (parsed.data.invoice !== undefined && parsed.data.invoice !== reference.invoice) ||
      (reference.consignmentId && parsed.data.consignment_id !== undefined && parsed.data.consignment_id !== reference.consignmentId)) {
    throw new Error("Steadfast tracking response unavailable.");
  }
  return parsed.data.delivery_status;
}

export async function checkSteadfastReturn(credentials: SteadfastCredentials, id: string, invoice: string) {
  const response = await request(credentials, `status_with_return_status_by_cid/${encodeURIComponent(id)}`, {}, 3_000);
  if (response.status === 404) return null;
  const parsed = returnResponse.safeParse(await response.json());
  if (!response.ok || !parsed.success ||
      (parsed.data.invoice !== undefined && parsed.data.invoice !== invoice) ||
      (parsed.data.consignment_id !== undefined && parsed.data.consignment_id !== id)) {
    throw new Error("Steadfast return status unavailable.");
  }
  return steadfastReturnStatus(parsed.data.return_status) ?? steadfastReturnStatus(parsed.data.delivery_status);
}
