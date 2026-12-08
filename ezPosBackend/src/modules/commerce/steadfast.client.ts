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
const consignment = z.object({
  invoice: z.string(),
  consignment_id: z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String), z.string().regex(/^[1-9]\d{0,38}$/)]),
  tracking_code: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/),
  status: status.optional(),
});
const bookingResponse = z.object({ status: z.literal(200), consignment });
const trackingResponse = z.object({ status: z.literal(200), delivery_status: status });

async function request(credentials: SteadfastCredentials, path: string, options: RequestInit = {}) {
  return fetch(`${API}/${path}`, {
    ...options, redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Accept: "application/json", "Content-Type": "application/json", "Api-Key": credentials.apiKey, "Secret-Key": credentials.secretKey },
  });
}

export async function bookSteadfast(credentials: SteadfastCredentials, booking: Booking) {
  const response = await request(credentials, "create_order", { method: "POST", body: JSON.stringify(booking) });
  if (response.status === 401 || response.status === 403) return { kind: "rejected" } as const;
  const payload: unknown = await response.json();
  const parsed = bookingResponse.safeParse(payload);
  if (response.ok && parsed.success && parsed.data.consignment.invoice === booking.invoice) {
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
  if (!response.ok || !parsed.success) throw new Error("Steadfast tracking response unavailable.");
  return parsed.data.delivery_status;
}
