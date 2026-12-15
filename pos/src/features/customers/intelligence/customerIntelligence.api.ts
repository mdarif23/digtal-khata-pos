import { useQuery } from "@tanstack/react-query";
import axios from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";

const root = "/customer-intelligence";

export interface Filters {
  minPurchases?: number;
  maxRecency?: number;
  minNetSales?: number;
  segment?: string;
}
export interface Stats {
  purchases: number; first: string | null; last: string | null; recency: number | null;
  netSales: number; grossProfit: number | null; averageOrder: number | null;
  refunds: number; refundRate: number | null; discounts: number; medianInterval: number | null;
  window: { from: string; to: string; observations: number } | null;
  atRisk: boolean; next90DayRevenue: number | null; recommendation: string | null;
}
export interface Dashboard {
  currency: string; totalCustomers: number; periodStart: string; asOf: string;
  summary: Stats; anonymous: Stats; newCustomers: number; returningCustomers: number;
  newSales: number; returningSales: number; repeatRate: number | null; retentionRate: number | null;
  segments: Record<string, number>;
  monthly: { month: string; customers: number; returning: number; netSales: number; profit: number | null }[];
  secondPurchase: { rate: number | null; meanDays: number | null };
  loyalty: { tier: string; customers: number; purchases: number; netSales: number }[] | null;
  byChannel: (Stats & { channel: string })[];
  cohorts: { month: string; customers: number; retention: (number | null)[] }[];
  predictionEvaluation: { samples: number; windowHitRate: number | null; meanAbsoluteErrorDays: number | null };
  customers: (Stats & { id: number; name: string; segment: string; rfm: number[] })[];
}
export interface BuyAgain { variantId: number; name: string; sku: string | null; purchases: number }
export interface Profile {
  customer: { id: number; canonicalId: number; name: string; email: string | null; phone: string | null;
    address: string | null; group: string | null; createdAt: string | null; marketingOptIn: boolean;
    preferredChannel: "email" | "sms" | "whatsapp" | null; marketingSuppressed: boolean };
  currency: string; stats: Stats; totalHistory: number;
  history: { id: number; channel: string; locationId: number | null; day: string; gross: number; refund: number }[];
  products: BuyAgain[];
  byChannel: (Stats & { channel: string })[];
  windows: (Stats & { days: number })[];
  loyalty: { balance: number; tier: { name: string } | null; lifetimeEarned: number; lifetimeRedeemed: number; expiringSoon: number } | null;
  credit: { outstanding: number; available: number | null; creditLimit: number | null } | null;
  storeCredit: number | null;
  warranties: { id: number; status: string; expiryDate: string }[] | null;
  requests: { id: number; name: string; status: string; createdAt: string }[] | null;
  predictions: { id: number; asOf: string; from: string; to: string; status: string; actual: string | null;
    revenue90d: number | null; actualRevenue90d: number | null }[];
  activity: { id: number; type: string; saleId: number; at: string }[];
  paymentEvidence: { datedInvoices: number; overdueInvoices: number; overdueBalance: number; postedCollections: number; medianDaysToFirstCollection: number | null } | null;
  feedback: { id: number; category: string; rating: number | null; note: string; status: "open" | "resolved"; createdAt: string }[] | null;
}
export interface Segment { id: number; name: string; filters: Filters }
export interface Campaign { id: number; name: string; channel: string; status: string; audience: number; currentlyConsented: number; prepared: number; promotionId: number | null;
  scheduledAt: string | null; unitCost: number | null; accepted: number; simulated: number; skipped: number; needsReview: number }
export interface Pair { leftVariantId: number; rightVariantId: number; leftName: string; rightName: string; support: number; lift: number; confidence: number; baskets: number }
export interface Match { id: number; name: string; emailMatch: boolean; phoneMatch: boolean }
export interface LinkReview {
  profiles: { id: number; name: string; email: string | null; phone: string | null; sales: number; shopperAccounts: number;
    warranties: number; marketingOptIn: boolean; transactionalOptOut: boolean }[];
  balances: { id: number; credit: NonNullable<Profile["credit"]>; storeCredit: number; loyalty: Profile["loyalty"] }[];
}

export async function intelligenceGet<T>(path: string, params?: object, signal?: AbortSignal) {
  const response = await axios.get<{ data: T }>(root + path, { params, ...(signal ? { signal } : {}) });
  return response.data.data;
}

export async function exportIntelligence(params: object) {
  const response = await axios.get<Blob>(root + "/export", { params, responseType: "blob" });
  const url = URL.createObjectURL(response.data);
  const link = document.createElement("a");
  link.href = url;
  link.download = "customer-intelligence-" + new Date().toISOString().slice(0, 10) + ".csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function setFeedbackStatus(customerId: number, feedbackId: number, status: "open" | "resolved") {
  await axios.patch(root + "/profiles/" + customerId + "/feedback/" + feedbackId, { status });
}

export async function saveMarketingPreference(id: number, values: { preferred: string | null; suppressed: boolean }) {
  await axios.patch(root + "/profiles/" + id + "/marketing-preference", values);
}

export async function intelligencePost<T>(path: string, data?: object) {
  const response = await axios.post<{ data: T }>(root + path, data);
  return response.data?.data;
}

export function useIntelligence<T>(path: string, params?: object, enabled = true) {
  const business = useSessionStore((state) => state.businessId);
  const location = useSessionStore((state) => state.activeLocationId);
  const version = useSessionStore((state) => state.version);
  return useQuery({
    queryKey: ["customer-intelligence", business, location, version, path, params],
    queryFn: ({ signal }) => intelligenceGet<T>(path, params, signal),
    enabled: enabled && business !== null,
    retry: false,
    staleTime: 15_000,
  });
}

export function money(cents: number | null, currency = "BDT") {
  if (cents === null) return "—";
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(cents / 100);
}

export function percent(fraction: number | null) {
  return fraction === null ? "—" : new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(fraction);
}

export const channels: Record<string, string> = {
  pos: "POS", offline: "Offline POS", custom_storefront: "Storefront", woocommerce: "WooCommerce",
};

export function intelligenceError(error: unknown) {
  if (error && typeof error === "object" && "response" in error) {
    const response = error.response as { data?: { message?: string } } | undefined;
    if (response?.data?.message) return response.data.message;
  }
  return "Customer intelligence is unavailable. Try again.";
}
