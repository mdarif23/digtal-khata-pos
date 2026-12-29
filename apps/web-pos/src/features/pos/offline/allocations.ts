import { destination } from "./continuity.js";
import { cancelDraftSave } from "./cartPersistence.js";
import axios, { onStoreServer, getBoundTerminalId, getActiveLocationId } from "../../../api/axios.js";
import {
  idbGet,
  registerScope,
  STORE_GRANTS,
  STORE_CART,
  STORE_OUTBOX,
  openDb,
  type OutboxEntry,
} from "./db.js";

/**
 * Offline stock allocations (Phase 3) — the browser side of the
 * server-enforced allowance ledger. When the terminal goes offline (or the
 * cashier taps "prepare offline"), the granted allowances are cached here;
 * add-to-cart gates against the REMAINING allowance so two disconnected
 * terminals can never sell the same units.
 *
 * Checkout debits all base units in the same transaction as the outbox write.
 */

export interface GrantAllocation {
  variantId: number;
  storeHeld?: boolean;
  allocatedQty: number;
  consumedQty: number;
  remainingQty: number;
  policy: "allocated" | "blocked" | "open";
  expiresAt: string;
}

interface GrantsBlob {
  destination?: string;
  scope: string;
  allocations: GrantAllocation[];
  savedAt: string;
  revision?: string;
  sharded?: boolean;
}

// Preserve the existing store and its legacy single-record format on read.
// Only rewrite the buckets touched by a cart. The header and outbox still
// participate in the same IndexedDB transaction as every changed bucket.
const bucket = (scope: string, id: number) => scope + "/v/" + (id % 256);
const bucketRange = (scope: string) => IDBKeyRange.bound(scope + "/v/", scope + "/v/\uffff");
type Bucket = Pick<GrantsBlob, "scope" | "allocations">;

// Separate from replaceable snapshots. A new profile or a cleared IndexedDB
// must never speak for the browser that may still have unsent payments.
const ownerKey = (scope: string, target: string) => "grant-owner/" + scope + "/" + target;
type GrantOwner = { scope: string; id: string; drainedThrough: number };

async function inspectQueue(scope: string, target: string) {
  const db = await openDb();
  return new Promise<{browserCacheId:string; drainedThrough?:number}>((resolve,reject) => {
    // Serialize this checkpoint with reserveOfflineSale across all tabs. Check
    // every cashier's outbox, including legacy, failed and in-flight entries.
    const tx = db.transaction([STORE_GRANTS, STORE_OUTBOX], "readwrite");
    const grants = tx.objectStore(STORE_GRANTS);
    const key = ownerKey(scope,target);
    const previous = grants.get(key);
    const queue = tx.objectStore(STORE_OUTBOX);
    const total = queue.count();
    const synced = queue.index("status").count("synced");
    let report: {browserCacheId:string; drainedThrough?:number};
    tx.onabort = () => reject(tx.error ?? new Error("Could not verify the offline queue."));
    tx.oncomplete = () => resolve(report);
    synced.onsuccess = () => {
      const owner: GrantOwner = previous.result ?? {scope:key,id:crypto.randomUUID(),drainedThrough:0};
      report = {browserCacheId:owner.id};
      if (total.result === synced.result) {
        // A clock rollback after this transaction cannot make an expired
        // allowance spendable again, even if the server reply is lost.
        owner.drainedThrough = Math.max(owner.drainedThrough,Date.now());
        report.drainedThrough = owner.drainedThrough;
      }
      grants.put(owner);
    };
  });
}

// This check must work even if the catalog is empty, filtered, or no longer
// includes the expired products. Do not create a new owner for a missing cache.
export async function releaseExpiredReservations() {
  const scope = registerScope("grants");
  const target = destination();
  if (getBoundTerminalId() === null || getActiveLocationId() === null) return;
  const owner = await idbGet<GrantOwner>(STORE_GRANTS, ownerKey(scope, target));
  if (!owner?.id) return;
  const checkpoint = await inspectQueue(scope, target);
  if (!checkpoint.drainedThrough || checkpoint.browserCacheId !== owner.id ||
      registerScope("grants") !== scope || destination() !== target) return;
  await axios.post("/offline/allocations", {
    variantIds: [], requestedOnly: true, releaseExpiredOnly: true, ...checkpoint,
  }, { timeout: 5000 });
}

function writeBuckets(store: IDBObjectStore, scope: string, rows: GrantAllocation[]) {
  const groups = new Map<string, GrantAllocation[]>();
  for (const grant of rows) {
    const key = bucket(scope, grant.variantId);
    const group = groups.get(key) ?? [];
    group.push(grant);
    groups.set(key, group);
  }
  for (const [key, allocations] of groups) store.put({ scope: key, allocations } satisfies Bucket);
}

function validGrant(g: GrantAllocation) {
  return ["open", "allocated", "blocked"].includes(g.policy) &&
    [g.allocatedQty, g.consumedQty, g.remainingQty].every(n => Number.isFinite(n) && n >= 0) &&
    Math.abs(g.remainingQty - Math.max(0, Math.round((g.allocatedQty - g.consumedQty) * 1000) / 1000)) < 1e-8 &&
    Number.isFinite(Date.parse(g.expiresAt));
}

export async function prepareOffline(variantIds: number[]): Promise<GrantAllocation[]> {
  const unique = [...new Set(variantIds)].filter((id) => Number.isInteger(id) && id > 0);
  const scope = registerScope("grants");
  if (getBoundTerminalId() === null || getActiveLocationId() === null) return [];
  const target = destination();
  const before = await idbGet<GrantsBlob>(STORE_GRANTS, scope);
  const checkpoint = await inspectQueue(scope, target);
  // Build a replacement in memory. Interrupted refreshes never overwrite
  // a usable cache with just the first page or replenish a pending sale.
  const byVariant = new Map<number, GrantAllocation>();
  for (let start = 0; start < unique.length; start += 2000) {
    const variantIds = unique.slice(start, start + 2000);
    if (target !== destination() || scope !== registerScope("grants")) return [];
    const res = await axios.post<{ data: GrantAllocation[] }>("/offline/allocations", {
      variantIds, requestedOnly: true, ...checkpoint,
    });
    const requested = new Set(variantIds);
    for (const grant of res.data.data) {
      // Blocked and serial variants may be absent. Unexpected rows or
      // contradictory quantities invalidate the entire refresh.
      if (!requested.has(grant.variantId) || byVariant.has(grant.variantId) || !validGrant(grant)) {
        throw new Error("Invalid offline allowance response.");
      }
      byVariant.set(grant.variantId, grant);
    }
  }
  const allocations = [...byVariant.values()];
  if (scope !== registerScope("grants")) return [];
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_GRANTS, STORE_OUTBOX], "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Could not refresh offline allowances."));
    const grants = tx.objectStore(STORE_GRANTS);
    const current = grants.get(scope);
    const status = tx.objectStore(STORE_OUTBOX).index("status");
    const failed = status.getAll("failed");
    const pending = status.getAll("pending");
    pending.onsuccess = () => {
      // A late response must never replenish units spent since the request.
      if (target !== destination() || scope !== registerScope("grants") || current.result?.revision !== before?.revision ||
          [...failed.result, ...pending.result].some((e: OutboxEntry) => (!e.kind || e.kind === "sale") && (!e.scope || e.scope === registerScope("outbox")))) return;
      grants.delete(bucketRange(scope));
      writeBuckets(grants, scope, allocations);
      grants.put({ scope, destination: target, sharded: true, allocations: [], savedAt: new Date().toISOString(), revision: crypto.randomUUID() } satisfies GrantsBlob);
    };
  });
  return scope === registerScope("grants") ? getGrants() : [];
}

export async function getGrants(variantId?: number): Promise<GrantAllocation[]> {
  const scope = registerScope("grants");
  const db = await openDb();
  const rows = await new Promise<GrantAllocation[]>((resolve, reject) => {
    const tx = db.transaction(STORE_GRANTS);
    const store = tx.objectStore(STORE_GRANTS);
    const header = store.get(scope);
    const groups = store.getAll(variantId === undefined ? bucketRange(scope) : bucket(scope, variantId));
    const owner = store.get(ownerKey(scope, destination()));
    tx.onabort = () => reject(tx.error ?? new Error("Could not read offline allowances."));
    tx.oncomplete = () => {
      const rows: GrantAllocation[] = header.result?.destination !== destination() ? [] : header.result?.sharded
        ? (groups.result as Bucket[]).flatMap(g => g.allocations)
        : header.result?.allocations ?? [];
      resolve(rows.filter(row => Date.parse(row.expiresAt) > (owner.result?.drainedThrough ?? 0)));
    };
  });
  if (scope !== registerScope("grants")) return [];
  const now = Date.now();
  return rows.filter(a => (variantId === undefined || a.variantId === variantId) && Date.parse(a.expiresAt) > now);
}

export type AllowanceCheck =
  | { allowed: true }
  | { allowed: false; reason: string };

export function describeAllowances(grants: GrantAllocation[], variantIds: number[], store: boolean) {
  const requested = new Set(variantIds);
  const current = grants.filter(grant => requested.has(grant.variantId) && Date.parse(grant.expiresAt) > Date.now());
  const positive = current.filter(grant => grant.remainingQty > 0 && grant.policy !== "blocked" && (!store || grant.storeHeld)).length;
  return `Offline allowances refreshed. ${positive} of ${requested.size} variants have a positive allowance. ` +
    `${current.length - positive} have no usable units and ${requested.size - current.length} have no grant.`;
}

/** Gate an offline add-to-cart against the cached allowance. */
export async function checkAllowance(
  variantId: number,
  quantity: number,
): Promise<AllowanceCheck> {
  if (getBoundTerminalId() === null || getActiveLocationId() === null) {
    return { allowed: false, reason: "Connect and set up this PC as a terminal before selling offline." };
  }
  const grants = await getGrants(variantId);
  const grant = grants.find((g) => g.variantId === variantId);
  if (!grant) return { allowed: false, reason: "No offline allowance for this product. Reconnect to sell it." };
  if (onStoreServer() && !grant.storeHeld) {
    return { allowed: false, reason: "Reconnect to the store server to reserve this item for offline checkout." };
  }
  if (grant.policy === "blocked") {
    return { allowed: false, reason: "This product cannot be sold offline." };
  }
  if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(grant.remainingQty) || quantity > grant.remainingQty + 1e-8) {
    return {
      allowed: false,
      reason: `Offline allowance reached. This terminal can sell ${grant.remainingQty} unit(s) before sync, including the cart. Reconnect or reduce the quantity.`,
    };
  }
  return { allowed: true };
}

export async function clearGrants(): Promise<void> {
  const scope = registerScope("grants");
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_GRANTS, "readwrite");
    tx.onabort = () => reject(tx.error ?? new Error("Could not clear allowances."));
    tx.oncomplete = () => resolve();
    const store = tx.objectStore(STORE_GRANTS);
    store.delete(bucketRange(scope));
    store.put({ scope, allocations: [], revision: crypto.randomUUID(), savedAt: new Date().toISOString() } satisfies GrantsBlob);
  });
}

export type OfflineDemand = { variantId: number; baseQty: number };

export function debitGrants(grants: GrantAllocation[], items: OfflineDemand[], now = Date.now(), store = false) {
  if (!items.length) throw new Error("An offline sale requires a cart.");
  const needed = new Map<number, number>();
  for (const { variantId, baseQty } of items) {
    if (!Number.isFinite(baseQty) || baseQty <= 0) throw new Error("Invalid offline quantity.");
    needed.set(variantId, (needed.get(variantId) ?? 0) + baseQty);
  }
  const byId = new Map(grants.map(grant => [grant.variantId, grant]));
  for (const [id, quantity] of needed) {
    const grant = byId.get(id);
    if (store && grant?.storeHeld !== true) throw new Error("Reconnect to the store server to reserve this item for offline checkout.");
    if (!grant || !(Date.parse(grant.expiresAt) > now) || !["open", "allocated"].includes(grant.policy)) {
      throw new Error("Reconnect to check offline availability for variant " + id + ".");
    }
    if (!Number.isFinite(grant.remainingQty) || quantity > grant.remainingQty + 1e-8) {
      throw new Error("Offline allowance exceeded for variant " + id + ". Reconnect or reduce the quantity.");
    }
  }
  return grants.map(grant => {
    const used = needed.get(grant.variantId) ?? 0;
    return used ? { ...grant, consumedQty: grant.consumedQty + used,
      remainingQty: Math.max(0, grant.remainingQty - used) } : grant;
  });
}

// IndexedDB serializes overlapping read/write transactions across tabs.
// No receipt may be issued until both the debit and the sale have committed.
export async function reserveOfflineSale(entry: OutboxEntry, demand: OfflineDemand[]): Promise<void> {
  if (getBoundTerminalId() === null || getActiveLocationId() === null) {
    throw new Error("Bind this terminal and connect to refresh stock before selling offline.");
  }
  const scope = registerScope("grants");
  const draftScope = registerScope("cart");
  cancelDraftSave();
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_GRANTS, STORE_OUTBOX, STORE_CART], "readwrite");
    const grants = tx.objectStore(STORE_GRANTS);
    const outbox = tx.objectStore(STORE_OUTBOX);
    const existing = outbox.get(entry.clientSaleId);
    const keys = new Set(demand.map(item => bucket(scope, item.variantId)));
    const groups = [...keys].map(key => grants.get(key));
    const owner = grants.get(ownerKey(scope, destination()));
    const request = grants.get(scope);
    let reason: unknown;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(reason ?? tx.error ?? new Error("Could not save offline sale."));
    request.onsuccess = () => {
      try {
        if (scope !== registerScope("grants") || entry.scope !== registerScope("outbox") || draftScope !== registerScope("cart")) throw new Error("Register changed. Reopen checkout.");
        if (existing.result) throw new Error("This sale is already recorded. Check sync history.");
        const blob: GrantsBlob | undefined = request.result;
        if (entry.destination !== destination() || entry.destination !== blob?.destination) {
          throw new Error("Reconnect to refresh this server's stock allowance.");
        }
        const rows = blob?.sharded
          ? groups.flatMap(group => (group.result as Bucket | undefined)?.allocations ?? [])
          : blob?.allocations ?? [];
        const now = Math.max(Date.now(), owner.result?.drainedThrough ?? 0);
        const allocations = debitGrants(rows, demand, now, onStoreServer());
        if (blob?.sharded) writeBuckets(grants, scope, allocations);
        grants.put({ ...blob, scope, allocations: blob?.sharded ? [] : allocations, revision: crypto.randomUUID() });
        outbox.add(entry);
        // The cart and key must not reappear after a crash following the debit.
        tx.objectStore(STORE_CART).put({ scope: draftScope, cart: [], checkoutIdempotencyKey: null,
          destination: entry.destination, savedAt: entry.recordedAt });
      } catch (err) {
        reason = err;
        tx.abort();
      }
    };
  });
}
