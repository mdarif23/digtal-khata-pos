import { useOfflineStore } from "./offlineStore.js";
import {
  bindSessionScope,
  cacheCatalog,
  idbGet,
  idbPut,
  readCatalog,
  registerScope,
  STORE_CUSTOMERS,
  STORE_PRODUCTS,
  requestPersistentStorage,
} from "./db.js";

/**
 * Catalog caching for offline checkout (Module 10): every successful load
 * of products/customers is cached in IndexedDB, scoped per user, business, location and register.
 * When the API is unreachable the cached copy loads instead — clearly
 * flagged as offline data via offlineMode.
 */

/** Call once after the session resolves (bootstrap in api/axios). */
export function bindOfflineSession(
  userId: number | string,
  businessId: number | string,
): void {
  bindSessionScope(userId, businessId);
  void requestPersistentStorage();
}

function isNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const failure = err as { response?: unknown; code?: string; isAxiosError?: boolean };
  if (failure.response !== undefined || failure.code === "ERR_CANCELED") return false;
  // Browser Axios network errors may omit response entirely. Never substitute
  // a stored catalog for an HTTP denial or a canceled page navigation.
  return "response" in err || (failure.isAxiosError === true &&
    ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT"].includes(failure.code ?? ""));
}

/**
 * Loads products with an IndexedDB fallback. Returns the list plus whether
 * it came from the cache. The caller pushes the result into its store with
 * its existing shape — nothing else changes.
 */
export async function loadProductsWithCache<T>(
  fetcher: () => Promise<T[]>,
): Promise<{ data: T[]; fromCache: boolean; persisted?: boolean }> {
  if (window.ezposDesktop) return { data:await fetcher(),fromCache:false };
  const scope = registerScope("products");
  try {
    const data = await fetcher();
    if (scope !== registerScope("products")) throw new Error("Register changed during catalog refresh.");
    // Only advertise a completed download after IndexedDB commits. A full
    // disk must not prevent the cashier from using the online catalog.
    const persisted = await cacheCatalog(STORE_PRODUCTS, scope, data).then(() => true, () => false);
    if (scope !== registerScope("products")) throw new Error("Register changed during catalog save.");
    useOfflineStore.getState().offlineMode === true &&
      useOfflineStore.setState({ offlineMode: false });
    return { data, fromCache: false, persisted };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    if (scope !== registerScope("products")) throw err;
    const cached = await readCatalog<T>(STORE_PRODUCTS, scope);
    if (cached === null || scope !== registerScope("products")) throw err;
    useOfflineStore.setState({ offlineMode: true, online: false });
    return { data: cached, fromCache: true };
  }
}

/** Same fallback contract for customers. */
export async function loadCustomersWithCache<T>(
  fetcher: () => Promise<T[]>,
): Promise<{ data: T[]; fromCache: boolean }> {
  if (window.ezposDesktop) return { data:await fetcher(),fromCache:false };
  const scope = registerScope("customers");
  try {
    const data = await fetcher();
    if (scope !== registerScope("customers")) throw new Error("Register changed during customer refresh.");
    void cacheCatalog(STORE_CUSTOMERS, scope, data as unknown[]).catch(() => undefined);
    return { data, fromCache: false };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    const cached = await readCatalog<T>(STORE_CUSTOMERS, scope);
    if (cached === null || scope !== registerScope("customers")) throw err;
    return { data: cached, fromCache: true };
  }
}

// ---------------------------------------------------------------------------
// P3 Phase 2 (D10): batch snapshots for batch-tracked variants. Cached at
// allowance-refresh time; offline add-to-cart for a batch product requires
// cached batch rows (a batch line without batch truth is blocked, mirroring
// the serial-tracked hard block) and the FEFO-first cached batch attaches to
// the line automatically — the server re-validates everything at sync.
// ---------------------------------------------------------------------------

export interface CachedBatch {
  scanCode?: string;
  id: number;
  batchNumber: string;
  quantityRemaining: number;
  expiryDate: string | null;
  expiryStatus: "valid" | "expiring_soon" | "expired" | "no_expiry";
  requiresConnectedCheckout?: boolean;
  sellableUntil?: number | null;
}

interface BatchesBlob {
  scope: string;
  byVariant: Record<string, CachedBatch[]>;
  savedAt: string;
}

export async function cacheVariantBatches(
  entries: { variantId: number; batches: CachedBatch[] }[],
): Promise<void> {
  const byVariant: Record<string, CachedBatch[]> = {};
  for (const entry of entries) {
    byVariant[String(entry.variantId)] = entry.batches;
  }
  await idbPut(STORE_PRODUCTS, {
    scope: registerScope("batches"),
    byVariant,
    savedAt: new Date().toISOString(),
  } satisfies BatchesBlob);
}

export async function readVariantBatches(
  variantId: number,
): Promise<CachedBatch[] | null> {
  const scope = registerScope("batches");
  const blob = await idbGet<BatchesBlob>(STORE_PRODUCTS, scope);
  if (!blob || scope !== registerScope("batches")) return null;
  return blob.byVariant[String(variantId)]?.filter((batch) =>
    !batch.requiresConnectedCheckout && batch.expiryStatus !== "expired" &&
    (batch.expiryDate === null || (typeof batch.sellableUntil === "number" && batch.sellableUntil > Date.now())),
  ) ?? null;
}
