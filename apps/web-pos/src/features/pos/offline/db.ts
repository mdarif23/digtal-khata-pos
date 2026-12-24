/**
 * Minimal IndexedDB wrapper for the offline POS (Module 10). No dependency:
 * the raw API is small and keeping it dependency-free honors the master
 * prompt's "avoid unnecessary dependencies".
 *
 * Stores:
 * - catalog_products / catalog_customers — cached authorized data, keyed by
 *   the POS user+business scope so a shared device never leaks another
 *   business's catalog.
 * - outbox — durable offline sale queue. Survives browser refresh and
 *   restart; the browser may evict it only under storage pressure (best
 *   practice: request persistent storage — see requestPersistentStorage).
 * - sync_log — synchronization history (bounded, newest last).
 *
 * localStorage is deliberately NOT used as the transaction database.
 */

const DB_NAME = "ezpos-offline";
const DB_VERSION = 4;

export const STORE_PRODUCTS = "catalog_products";
export const STORE_CUSTOMERS = "catalog_customers";
export const STORE_DELIVERY_ZONES = "catalog_delivery_zones";
export const STORE_OUTBOX = "outbox";
export const STORE_CART = "active_cart";
export const STORE_SYNC_LOG = "sync_log";
export const STORE_GRANTS = "offline_grants";

export type ScopeKey = string;

let sessionScope: { user: number | string; business: number | string } = {
  user: "anon",
  business: "none",
};

/**
 * Called once per session bootstrap so cached data and the outbox are
 * scoped per user+business — a shared device never leaks another
 * business's catalog or outbox.
 */
export function bindSessionScope(user: number | string, business: number | string): void {
  sessionScope = { user, business };
}

/** Scope prefix for catalog stores. */
export function scopeKey(prefix: string): ScopeKey {
  return `${prefix}:${sessionScope.user}:${sessionScope.business}`;
}

let register = "";
let location: number | null = null;
export const registerLocation = () => location;
export function bindOutboxScope(locationId: number | null, terminalId: number | null) {
  location = locationId;
  register = ":l" + (locationId ?? "none") + ":t" + (terminalId ?? "none");
}
export function registerScope(prefix: string): string {
  return scopeKey(prefix) + register;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (globalThis.window?.ezposDesktop) return Promise.reject(new Error("Browser storage is not available on this register."));
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_PRODUCTS)) {
        db.createObjectStore(STORE_PRODUCTS, { keyPath: "scope" });
      }
      if (!db.objectStoreNames.contains(STORE_CUSTOMERS)) {
        db.createObjectStore(STORE_CUSTOMERS, { keyPath: "scope" });
      }
      if (!db.objectStoreNames.contains(STORE_DELIVERY_ZONES)) {
        db.createObjectStore(STORE_DELIVERY_ZONES, { keyPath: "scope" });
      }
      if (!db.objectStoreNames.contains(STORE_CART)) {
        db.createObjectStore(STORE_CART, { keyPath: "scope" });
      }
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        const outbox = db.createObjectStore(STORE_OUTBOX, {
          keyPath: "clientSaleId",
        });
        outbox.createIndex("status", "status");
        outbox.createIndex("recordedAt", "recordedAt");
      }
      if (!db.objectStoreNames.contains(STORE_GRANTS)) {
        db.createObjectStore(STORE_GRANTS, { keyPath: "scope" });
      }
      if (!db.objectStoreNames.contains(STORE_SYNC_LOG)) {
        const log = db.createObjectStore(STORE_SYNC_LOG, {
          autoIncrement: true,
        });
        log.createIndex("at", "at");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
  return dbPromise;
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

// --- generic helpers -------------------------------------------------------

export async function idbGet<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
  return withStore<T | undefined>(store, "readonly", (s) => s.get(key));
}

export async function idbPut(store: string, value: unknown): Promise<void> {
  await withStore(store, "readwrite", (s) => s.put(value as never));
}

export async function idbDelete(store: string, key: IDBValidKey): Promise<void> {
  await withStore(store, "readwrite", (s) => s.delete(key));
}

export async function idbGetAll<T>(store: string): Promise<T[]> {
  return withStore<T[]>(store, "readonly", (s) => s.getAll() as IDBRequest<T[]>);
}

// --- catalog cache ----------------------------------------------------------

export async function cacheCatalog(
  store: string,
  scope: ScopeKey,
  data: unknown[],
): Promise<void> {
  const {destination}=await import("./continuity.js");
  await idbPut(store, { scope, data, destination:destination(), cachedAt: new Date().toISOString() });
}

export async function readCatalog<T>(
  store: string,
  scope: ScopeKey,
): Promise<T[] | null> {
  const row = await idbGet<{ scope: string; data: T[]; cachedAt: string }>(
    store,
    scope,
  );
  if(!row) return null;
  const {destination}=await import("./continuity.js");
  return (row as {destination?:string}).destination===destination()?row.data:null;
}

// --- outbox ------------------------------------------------------------------

export type OutboxStatus = "pending" | "synced" | "failed";

export type OutboxKind =
  | "sale"
  | "customer"
  | "drawer.open"
  | "drawer.movement"
  | "drawer.close";

export interface OutboxEntry {
  version?: number;
  destination?:string;
  serverSaleId?:number;
  scope?: string;
  /** Client-generated transaction id — the sale idempotency key / op id. */
  clientSaleId: string;
  status: OutboxStatus;
  payload: unknown; // CreateSalePayload or an offline op payload
  invoiceNumber: string | null;
  recordedAt: string;
  syncedAt: string | null;
  attempts: number;
  lastError: string | null;
  /** WP-014/A3-001: backend rejection code (e.g. SURFACE_NOT_ACTIVE) —
   * matched by retryFailed without depending on the message wording. */
  errorCode?: string;
  /** Cashier-facing summary for the sync history dialog. */
  summary: { total: number; itemCount: number; customerName: string | null };
  /** Phase 3: op kind (default 'sale'). */
  kind?: OutboxKind;
  /** True when the op was CREATED offline → replay via /api/offline/sync. */
  offlineOrigin?: boolean;
  /** Set when the backend applied the op but flagged a conflict. */
  conflictId?: number;
}

export async function putOutboxEntry(entry: OutboxEntry): Promise<void> {
  const scope = registerScope("outbox");
  const changed = new Error("The saved payment belongs to a different register.");
  if (entry.scope !== scope) throw changed;
  const db = await openDb();
  // The key is shared across sessions and tabs. A scoped read alone cannot
  // distinguish a missing key from a payment owned by another register.
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_OUTBOX, "readwrite");
    const store = tx.objectStore(STORE_OUTBOX);
    const current = store.get(entry.clientSaleId);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? changed);
    current.onsuccess = () => {
      const saved: OutboxEntry | undefined = current.result;
      if (scope !== registerScope("outbox") || entry.scope !== scope ||
          (saved && (saved.scope !== scope || saved.destination !== entry.destination))) {
        tx.abort();
        return;
      }
      store.put(entry);
    };
  });
}

export async function getOutboxEntry(
  clientSaleId: string,
): Promise<OutboxEntry | undefined> {
  const entry = await idbGet<OutboxEntry>(STORE_OUTBOX, clientSaleId);
  return entry?.scope === registerScope("outbox") ? entry : undefined;
}

export async function listOutbox(): Promise<OutboxEntry[]> {
  const all = await idbGetAll<OutboxEntry>(STORE_OUTBOX);
  return all.filter(e => e.scope === registerScope("outbox")).sort((a, b) => String(a.recordedAt??"").localeCompare(String(b.recordedAt??"")));
}

export async function purgeSyncedBefore(iso: string): Promise<void> {
  const all = await listOutbox();
  const stale = all.filter(
    (e) => e.status === "synced" && (e.syncedAt ?? "").localeCompare(iso) < 0,
  );
  await Promise.all(stale.map((e) => idbDelete(STORE_OUTBOX, e.clientSaleId)));
}

// --- sync log (bounded history) ----------------------------------------------

export interface SyncLogEntry {
  destination?: string;
  scope?: string;
  at: string;
  kind: "sync_ok" | "sync_failed" | "conflict" | "recorded_offline";
  clientSaleId: string | null;
  detail: string;
}

export async function appendSyncLog(entry: SyncLogEntry): Promise<void> {
  await withStore(STORE_SYNC_LOG, "readwrite", (s) => s.add({ ...entry, scope: entry.scope ?? registerScope("outbox") }));
}

export async function readSyncLog(limit = 50): Promise<SyncLogEntry[]> {
  const all = await idbGetAll<unknown>(STORE_SYNC_LOG);
  const entries = all.filter(
    (v): v is SyncLogEntry => v !== null && typeof v === "object" && "at" in v,
  );
  return entries.filter(e => e.scope === registerScope("outbox")).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

// --- durability --------------------------------------------------------------

/** Ask the browser to keep our data under storage pressure. Best-effort. */
export async function requestPersistentStorage(): Promise<void> {
  try {
    if (navigator.storage?.persist) {
      await navigator.storage.persist();
    }
  } catch {
    // Not supported — the outbox still works, just with normal eviction.
  }
}

// Older records did not capture a register identity. Never replay them
// automatically on a shared browser or reveal their contents in history.
export async function legacyPendingCount() {
  const all = await idbGetAll<OutboxEntry>(STORE_OUTBOX);
  return all.filter(e => (!e.scope || (e.scope===registerScope("outbox") && !e.destination)) && e.status !== "synced").length;
}

export async function recoverLegacySale(reference: string, amount: number): Promise<void> {
  const scope = registerScope("outbox");
  const {destination}=await import("./continuity.js");
  const target=destination();
  const failure = "Could not match an unassigned offline sale. Check the full reference and amount.";
  if (!/:l[1-9]\d*:t[1-9]\d*$/.test(scope) || !reference || !Number.isFinite(amount) || amount <= 0)
    throw new Error(failure);
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_OUTBOX, STORE_SYNC_LOG], "readwrite");
    const outbox = tx.objectStore(STORE_OUTBOX);
    const request = outbox.get(reference);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new Error(failure));
    request.onsuccess = () => {
      const entry: OutboxEntry | undefined = request.result;
      const payload = entry?.payload as { idempotencyKey?: string; businessId?: number; locationId?: number; terminalId?: number } | undefined;
      if (!entry || entry.version !== undefined || (entry.scope&&entry.scope!==scope) || entry.destination || destination()!==target || entry.status === "synced" ||
        (entry.kind && entry.kind !== "sale") || payload?.idempotencyKey !== reference ||
        (payload.businessId != null && payload.businessId !== Number(sessionScope.business)) ||
        (payload.locationId != null && !scope.includes(":l" + payload.locationId + ":")) ||
        (payload.terminalId != null && !scope.endsWith(":t" + payload.terminalId)) ||
        amount !== entry.summary?.total || scope !== registerScope("outbox")) {
        tx.abort();
        return;
      }
      // Keep the original key and payload. A separate reviewed retry is
      // required and the server still enforces all permissions and stock rules.
      outbox.put({ ...entry, version: 1, scope,destination:target, kind: "sale", status: "failed",
        lastError: entry.lastError ?? "Recovered offline sale. Review the receipt before re-queuing." });
      tx.objectStore(STORE_SYNC_LOG).add({ scope, at: new Date().toISOString(), kind: "conflict",
        clientSaleId: reference, detail: "Original receipt matched. Waiting for a reviewed retry." });
    };
  });
}
