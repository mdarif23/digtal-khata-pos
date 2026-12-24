import { idbGet, idbPut, openDb, registerLocation, registerScope, scopeKey, STORE_CART, STORE_OUTBOX } from "./db.js";
import { currentTerminalId } from "../../../auth/terminalBinding.js";
import type { CheckoutRecord } from "@ezpos/pos-core";
import type { CartType } from "../types/cart.types.js";
import type { CreateSalePayload } from "../schemas/cart.schema.js";
import { checkpointDraft } from "./desktopDraft.js";
import { destination } from "./continuity.js";

type Draft = {
  scope: string;
  destination: string;
  cart: CartType[];
  checkoutIdempotencyKey: string | null;
  savedAt: string;
};
export type SavedCheckout = CheckoutRecord<CreateSalePayload>;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function legacyCartScope() {
  return scopeKey("cart") + ":t" + (currentTerminalId() ?? "none");
}

// Retain the checkout key so prior in-flight requests remain discoverable.
export function onlineCheckoutScope(locationId: number | null) {
  return legacyCartScope() + ":checkout:" + (locationId ?? "default");
}

function draft(cart: CartType[], checkoutIdempotencyKey: string | null): Draft {
  return { scope: registerScope("cart"), destination: destination(), cart, checkoutIdempotencyKey,
    savedAt: new Date().toISOString() };
}

export function cancelDraftSave() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
}

export function persistCartDebounced(cart: CartType[], key: string | null) {
  cancelDraftSave();
  // Windows acknowledges a durable SQLite write before returning an edit.
  // Retain the old async bridge and browser debounce for older readers.
  if(checkpointDraft(cart,key))return;
  // Capture the owner before the delay. Never write into the next cashier's scope.
  const snapshot = draft(cart, key);
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    if (window.ezposDesktop) {
      void window.ezposDesktop.saveCart(snapshot.cart,snapshot.checkoutIdempotencyKey).catch(() => undefined);
      return;
    }
    void idbPut(STORE_CART, snapshot).catch(() => undefined);
  }, 300);
}

export async function loadPersistedCart() {
  if (window.ezposDesktop) return window.ezposDesktop.draft();
  const scope = registerScope("cart");
  const target = destination();
  const legacy = legacyCartScope();
  const saved = await idbGet<Draft>(STORE_CART, scope);
  let row = saved;
  if (!row) {
    const previous = await idbGet<Draft>(STORE_CART, legacy);
    if (!previous?.cart?.length) return null;
    // Pre-versioned carts have no branch or destination. Only restore keyed
    // sales when the companion request proves which register owns them.
    if (previous.checkoutIdempotencyKey) {
      const pending = await loadOnlineCheckout(onlineCheckoutScope(registerLocation())).catch(() => null);
      if (pending?.payload.idempotencyKey !== previous.checkoutIdempotencyKey) return null;
    }
    row = previous;
  }
  if (scope !== registerScope("cart") || target !== destination() || !Array.isArray(row.cart) ||
      (saved ? row.destination !== target : row.destination && row.destination !== target)) return null;
  return { cart: row.cart, checkoutIdempotencyKey: row.checkoutIdempotencyKey };
}

export function persistCartNow(cart: CartType[], key: string | null) {
  cancelDraftSave();
  if (window.ezposDesktop) return window.ezposDesktop.saveCart(cart,key);
  return idbPut(STORE_CART, draft(cart, key));
}

export function clearPersistedCart() {
  return persistCartNow([], null);
}

export async function loadOnlineCheckout(scope: string): Promise<SavedCheckout | null> {
  if (window.ezposDesktop) {
    const record = await window.ezposDesktop.pending();
    if (record && record.scope !== scope) throw new Error("Check the original register.");
    return record;
  }
  const row = await idbGet<SavedCheckout>(STORE_CART, scope);
  if (!row) return null;
  // Only the original, unversioned direct-sale format can be upgraded.
  if (row.destination !== destination() || !row.payload?.idempotencyKey ||
      !(row.version === undefined && row.kind === undefined ||
        row.version === 1 && (row.kind === "sale" || row.kind === "card"))) {
    throw new Error("Verify the original checkout version and server before taking payment.");
  }
  return { ...row, version: 1, kind: row.kind ?? "sale" };
}

// Commit the original request and its cart in one transaction before any
// network side effect. A second tab can neither replace nor clear another key.
export async function writeCheckout(record: SavedCheckout, action: "save" | "applied" | "rejected", cart: CartType[] = []) {
  const key = record.payload.idempotencyKey;
  const snapshot = draft(cart, action === "save" ? key ?? null : null);
  if (!key || record.scope !== onlineCheckoutScope(registerLocation()) || record.destination !== snapshot.destination) throw new Error("Check the original register.");
  if (action !== "rejected") cancelDraftSave();
  if (window.ezposDesktop) {
    if (action === "save") return window.ezposDesktop.freeze(record,cart);
    return window.ezposDesktop.finish(key, action === "applied");
  }
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_CART, STORE_OUTBOX], "readwrite");
    const store = tx.objectStore(STORE_CART);
    const current = store.get(record.scope);
    const queued = tx.objectStore(STORE_OUTBOX).get(key);
    const saved = store.get(snapshot.scope);
    let error: unknown;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(error ?? tx.error ?? new Error("Checkout storage changed."));
    saved.onsuccess = () => {
      try {
        if (record.destination !== destination() || snapshot.scope !== registerScope("cart")) {
          throw new Error("Register changed during checkout.");
        }
        const existing = current.result;
        if (action === "save") {
          if (existing || queued.result) throw new Error("Check the original receipt.");
          store.put(snapshot);
          store.put(record);
        } else if (existing?.payload?.idempotencyKey === key && existing.destination === record.destination &&
                   (existing.kind ?? "sale") === record.kind && (existing.version ?? 1) === record.version) {
          if (action === "applied" && (!saved.result || saved.result.checkoutIdempotencyKey === key)) store.put(snapshot);
          store.delete(record.scope);
        }
      } catch (cause) {
        error = cause;
        tx.abort();
      }
    };
  });
}
