import axios, { getBoundTerminalId, getActiveLocationId } from "../../../api/axios.js";
import {
  idbGet,
  idbPut,
  registerScope,
  STORE_GRANTS,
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
  allocatedQty: number;
  consumedQty: number;
  remainingQty: number;
  policy: "allocated" | "blocked" | "open";
  expiresAt: string;
}

interface GrantsBlob {
  scope: string;
  allocations: GrantAllocation[];
  savedAt: string;
  revision?: string;
}

export async function prepareOffline(variantIds: number[]): Promise<GrantAllocation[]> {
  const unique = [...new Set(variantIds)].filter((id) => Number.isInteger(id) && id > 0);
  const scope = registerScope("grants");
  if (getBoundTerminalId() === null || getActiveLocationId() === null) return [];
  const before = await idbGet<GrantsBlob>(STORE_GRANTS, scope);
  // Build a replacement in memory. Interrupted refreshes never overwrite
  // a usable cache with just the first page or replenish a pending sale.
  const byVariant = new Map<number, GrantAllocation>();
  for (let start = 0; start < unique.length; start += 2000) {
    const variantIds = unique.slice(start, start + 2000);
    if (scope !== registerScope("grants")) return [];
    const res = await axios.post<{ data: GrantAllocation[] }>("/offline/allocations", {
      variantIds, requestedOnly: true,
    });
    const requested = new Set(variantIds);
    for (const grant of res.data.data) {
      if (requested.has(grant.variantId)) byVariant.set(grant.variantId, grant);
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
    const pending = tx.objectStore(STORE_OUTBOX).index("status").getAll("pending");
    pending.onsuccess = () => {
      // A late response must never replenish units spent since the request.
      if (scope !== registerScope("grants") || current.result?.revision !== before?.revision ||
          pending.result.some((e: OutboxEntry) => e.kind === "sale" && (!e.scope || e.scope === registerScope("outbox")))) return;
      grants.put({ scope, allocations, savedAt: new Date().toISOString(), revision: crypto.randomUUID() } satisfies GrantsBlob);
    };
  });
  return getGrants();
}

export async function getGrants(): Promise<GrantAllocation[]> {
  const blob = await idbGet<GrantsBlob>(STORE_GRANTS, registerScope("grants"));
  if (!blob) return [];
  const now = Date.now();
  return blob.allocations.filter((a) => new Date(a.expiresAt).getTime() > now);
}

export type AllowanceCheck =
  | { allowed: true }
  | { allowed: false; reason: string };

/** Gate an offline add-to-cart against the cached allowance. */
export async function checkAllowance(
  variantId: number,
  quantity: number,
): Promise<AllowanceCheck> {
  const grants = await getGrants();
  const grant = grants.find((g) => g.variantId === variantId);
  if (!grant) return { allowed: false, reason: "Reconnect to refresh the offline allowance for this product." };
  if (grant.policy === "blocked") {
    return { allowed: false, reason: "This product cannot be sold offline." };
  }
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > grant.remainingQty) {
    return {
      allowed: false,
      reason: `Offline allowance reached — ${grant.remainingQty} unit(s) left for this product until sync.`,
    };
  }
  return { allowed: true };
}

export async function clearGrants(): Promise<void> {
  await idbPut(STORE_GRANTS, {
    scope: registerScope("grants"),
    allocations: [],
    revision: crypto.randomUUID(),
    savedAt: new Date().toISOString(),
  } satisfies GrantsBlob);
}

export type OfflineDemand = { variantId: number; baseQty: number };

export function debitGrants(grants: GrantAllocation[], items: OfflineDemand[], now = Date.now()) {
  if (!items.length) throw new Error("An offline sale requires a cart.");
  const needed = new Map<number, number>();
  for (const { variantId, baseQty } of items) {
    if (!Number.isFinite(baseQty) || baseQty <= 0) throw new Error("Invalid offline quantity.");
    needed.set(variantId, (needed.get(variantId) ?? 0) + baseQty);
  }
  const byId = new Map(grants.map(grant => [grant.variantId, grant]));
  for (const [id, quantity] of needed) {
    const grant = byId.get(id);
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
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_GRANTS, STORE_OUTBOX], "readwrite");
    const grants = tx.objectStore(STORE_GRANTS);
    const outbox = tx.objectStore(STORE_OUTBOX);
    const existing = outbox.get(entry.clientSaleId);
    const request = grants.get(scope);
    let reason: unknown;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(reason ?? tx.error ?? new Error("Could not save offline sale."));
    request.onsuccess = () => {
      try {
        if (entry.scope !== registerScope("outbox")) throw new Error("Register changed. Reopen checkout.");
        if (existing.result) throw new Error("This sale is already recorded. Check sync history.");
        const blob: GrantsBlob | undefined = request.result;
        const allocations = debitGrants(blob?.allocations ?? [], demand);
        grants.put({ ...blob, scope, allocations, revision: crypto.randomUUID() });
        outbox.add(entry);
      } catch (err) {
        reason = err;
        tx.abort();
      }
    };
  });
}
