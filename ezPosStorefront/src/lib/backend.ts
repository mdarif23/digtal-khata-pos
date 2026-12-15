import {headers} from "next/headers";
import "server-only";
import { serverConfig, requireInternalToken } from "./config";

/**
 * Server-side client for the backend's internal storefront endpoints
 * (x-internal-token). Never exposed to the browser.
 */

export interface TenantConfig {
 growth?:{alerts:boolean;recovery:boolean;reviews:boolean;coupons:boolean;feed:boolean;support:string;social:boolean;ads:boolean;pixel?:string};
  available: boolean;
  storefront: {
    id: number;
    businessId: number;
    name: string;
    subdomain: string;
    themeId: string;
    config: Record<string, unknown>;
    seo: { title?: string; description?: string } | null;
    contact: {
      phone?: string;
      email?: string;
      address?: string;
      social?: { facebook?: string; instagram?: string; whatsapp?: string };
    } | null;
    flags: {
      storePickupEnabled: boolean;
      analyticsEnabled: boolean;
      searchIndexingEnabled: boolean;
      refundDeliveryOnFullReturn?: boolean;
      shopperAccountsEnabled: boolean;
    };
  };
  source: "published" | "preview";
  pages: Array<{
    id: number;
    slug: string;
    title: string;
    blocks?: Array<Record<string, unknown>>;
    seoTitle?: string | null;
    seoDescription?: string | null;
  }>;
  zones: Array<{
    id: number;
    name: string;
    areas: string[];
    rate: string | number;
    freeThreshold: string | number | null;
    estimatedDaysMin: number | null;
    estimatedDaysMax: number | null;
  }>;
  gatewayUnavailable?: boolean;
  paymentMethods?: Array<{ method: "cod" | "sslcommerz"; label: string | null }>;
  pickupBranches?:Array<{id:number;name:string;address:string|null;city:string|null;rule?:{open:string;cutoff:string;capacity:number}}>;
  pickupLocation?: { name: string; address: string | null; city: string | null; hours?:string;instructions?:string;preparationMinutes?:number;holdHours?:number;readyHours?:number } | null;
}

export interface GalleryImage {id:string;url:string;thumbnailUrl:string;small:string;large:string;alt:string;caption:string}
export interface StorefrontProduct {
  seoTitle?:string|null;seoDescription?:string|null;collection?:string;related?:number[];serial?:boolean;
  gallery?: GalleryImage[];
  id: number;
  name: string;
  description: string | null;
  categoryId: number | null;
  categoryName: string | null;
  brandId: number | null;
  brandName: string | null;
  hasVariants: boolean;
  images: string[];
  variants: Array<{
    gallery?:GalleryImage[]; imageIds?:string[];
    id: number;
    sku: string;
    price: number;
    isDefault: boolean;
    /** Comma-joined option values from the backend, e.g. "Red, Large". */
    options?: string;
    /** Display label "Football (Small)" from the backend. */
    name?: string;
    availability: number;
    unavailableReason?: string | null;
    pickupEligible?: boolean;
  }>;
}

export interface CatalogResult {
  products: StorefrontProduct[];
  total: number;
  page: number;
  pageSize: number;
  categories: Array<{ id: number; name: string }>;
  brands: Array<{ id: number; name: string }>;
}

async function internalFetch<T>(
  path: string,
  init: RequestInit & { revalidate?: number | false } = {},
): Promise<T | null> {
  const { revalidate = 60, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("x-internal-token", requireInternalToken());
  if (rest.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  let res: Response;
  try {
    res = await fetch(`${serverConfig.backendUrl}${path}`, {
      ...rest,
      headers,
      next: { revalidate },
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as
    | { data?: T }
    | null;
  return body?.data ?? null;
}

/**
 * Loads the tenant's full render payload. Cached per storefront+preview for
 * 60s (draft edits land on preview immediately via no-store; publishes go
 * live within a minute).
 */
export async function fetchTenantConfig(
  storefrontId: number,
  preview?: string,
): Promise<TenantConfig | null> {
  const query = new URLSearchParams({ storefrontId: String(storefrontId) });
  if (preview) query.set("preview", preview);
  return internalFetch<TenantConfig>(
    `/api/internal/storefront/config?${query.toString()}`,
    { revalidate: 0 },
  );
}

export interface CatalogQuery {
  feed?:boolean;
  collection?:string;
  storefrontId: number;
  search?: string;
  categoryId?: number;
  brandId?: number;
  sort?: string;
  page?: number;
}

export async function fetchCatalog(
  query: CatalogQuery,
): Promise<CatalogResult | null> {
  const params = new URLSearchParams({ storefrontId: String(query.storefrontId) });
  const preview=(await headers()).get("x-storefront-preview");
  if(preview)params.set("preview",preview);
  if(query.feed)params.set("feed","1");
  if(query.collection)params.set("collection",query.collection);
  if (query.search) params.set("search", query.search);
  if (query.categoryId) params.set("categoryId", String(query.categoryId));
  if (query.brandId) params.set("brandId", String(query.brandId));
  if (query.sort) params.set("sort", query.sort);
  if (query.page) params.set("page", String(query.page));
  return internalFetch<CatalogResult>(`/api/internal/storefront/catalog?${params.toString()}`, {
    revalidate: 0,
  });
}

export async function fetchProduct(
  storefrontId: number,
  productId: number,
): Promise<StorefrontProduct | null> {
  const preview=(await headers()).get("x-storefront-preview");
  return internalFetch<StorefrontProduct>(
    `/api/internal/storefront/products/${productId}?storefrontId=${storefrontId}${preview?"&preview="+encodeURIComponent(preview):""}`,
    { revalidate: 0 },
  );
}

export interface CheckoutResponse {
  saleId: number;
  invoiceNumber: string;
  status: string;
  total: number;
  deliveryFee: number;
  currency: string;
  duplicated: boolean;
}

export interface CheckoutQuote {
  refundDeliveryOnFullReturn?: boolean;
  couponDiscount?:number;
  subtotal: number;
  deliveryFee: number;
  total: number;
  lines: { variantId: number; unitPrice: number; lineTotal: number }[];
}

export async function submitCheckout(
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; message: string; data?: CheckoutResponse; code?: string; quote?: CheckoutQuote }> {
  let res: Response;
  try {
    res = await fetch(
      `${serverConfig.backendUrl}/api/internal/storefront/orders`,
      {
        method: "POST",
        headers: {
          "x-internal-token": serverConfig.internalToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
      },
    );
  } catch {
    return { ok: false, message: "We could not reach the store. Try again." };
  }
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; message?: string; data?: CheckoutResponse; code?: string; quote?: CheckoutQuote }
    | null;
  return {
    ok: res.ok && body?.success === true,
    message: body?.message ?? (res.ok ? "Order placed." : "Checkout failed."),
    data: body?.data,
    code:body?.code,
    quote: res.status === 409 ? body?.quote : undefined,
  };
}

export interface TrackedOrder {
  invoiceNumber: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string | null;
  total: number;
  createdAt: string;
}

export async function trackOrder(
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; message: string; data?: TrackedOrder }> {
  let res: Response;
  try {
    res = await fetch(
      `${serverConfig.backendUrl}/api/internal/storefront/orders/track`,
      {
        method: "POST",
        headers: {
          "x-internal-token": serverConfig.internalToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
      },
    );
  } catch {
    return { ok: false, message: "We could not reach the store. Try again." };
  }
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; message?: string; data?: TrackedOrder }
    | null;
  return {
    ok: res.ok && body?.success === true,
    message: body?.message ?? "Lookup failed.",
    data: body?.data,
  };
}

export interface VerifyPaymentResult {
  paid: boolean;
  saleId: number;
  invoiceNumber: string;
  amount: number;
  status: string;
  message: string;
}

/** Post-redirect payment verification (server-side core on the backend). */
export async function verifyOrderPayment(
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; message: string; data?: VerifyPaymentResult }> {
  let res: Response;
  try {
    res = await fetch(
      `${serverConfig.backendUrl}/api/internal/storefront/orders/pay/verify`,
      {
        method: "POST",
        headers: {
          "x-internal-token": requireInternalToken(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
      },
    );
  } catch {
    return { ok: false, message: "We could not reach the store. Try again." };
  }
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; message?: string; data?: VerifyPaymentResult }
    | null;
  return {
    ok: res.ok && body?.success === true,
    message: body?.message ?? "Verification failed.",
    data: body?.data,
  };
}

export interface ShopperProfile {
  id: number;
  email: string;
  fullName: string | null;
  phone: string | null;
}

export interface ShopperOrder {
  invoiceNumber: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string | null;
  total: number;
  createdAt: string;
}

export interface ShopperMe {
  shopper: ShopperProfile;
  orders: ShopperOrder[];
}

export async function shopperSession(
  mode: "login" | "register",
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; message: string; token?: string }> {
  let res: Response;
  try {
    res = await fetch(
      `${serverConfig.backendUrl}/api/internal/storefront/shoppers/${mode}`,
      {
        method: "POST",
        headers: {
          "x-internal-token": requireInternalToken(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
      },
    );
  } catch {
    return { ok: false, message: "We could not reach the store. Try again." };
  }
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; message?: string; data?: { token?: string } }
    | null;
  return {
    ok: res.ok && body?.success === true,
    message: body?.message ?? "Sign-in failed.",
    token: body?.data?.token,
  };
}

export async function shopperMe(
  storefrontId: number,
  token: string,
): Promise<{ ok: boolean; message: string; data?: ShopperMe }> {
  let res: Response;
  try {
    res = await fetch(
      `${serverConfig.backendUrl}/api/internal/storefront/shoppers/me?storefrontId=${storefrontId}`,
      {
        headers: {
          "x-internal-token": requireInternalToken(),
          Authorization: `Bearer ${token}`,
        },
        cache: "no-store",
      },
    );
  } catch {
    return { ok: false, message: "We could not reach the store. Try again." };
  }
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; message?: string; data?: ShopperMe }
    | null;
  return {
    ok: res.ok && body?.success === true,
    message: body?.message ?? "Could not load the account.",
    data: body?.data,
  };
}

export function sitemapProducts(id:number){return internalFetch<{ids:number[]}>("/api/internal/storefront/catalog?storefrontId="+id+"&sitemap=1",{revalidate:0})}
