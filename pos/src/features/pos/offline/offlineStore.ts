import { create } from "zustand";
import { isAxiosError } from "axios";
import axios, { bootstrapSession, getBoundTerminalId } from "../../../api/axios.js";
import { refreshStockAfterTransaction } from "../stores/useSalesStore.js";
import {
  appendSyncLog,
  getOutboxEntry,
  listOutbox,
  putOutboxEntry,
  readSyncLog,
  requestPersistentStorage,
  type OutboxEntry,
  type SyncLogEntry,
} from "./db.js";

/**
 * Offline POS state + synchronization engine (Module 10).
 *
 * A sale recorded offline lives in the durable outbox with a client-generated
 * transaction id that doubles as the backend's sale idempotency key —
 * replaying it can NEVER create a duplicate sale, no matter how many times
 * the sync engine retries (the backend returns the original invoice).
 *
 * Sync rules:
 * - only network failures keep an entry pending (backoff + auto-retry);
 * - a backend REJECTION marks the entry failed → requires manual review
 *   (stale price, deleted product, insufficient stock, offline payment not
 *   permitted) — failed entries are never silently dropped or retried;
 * - history (synced + failed + log) is visible to the cashier.
 */

export interface OfflineSaleInput {
  opId?: string;
  payload: unknown; // CreateSalePayload
  summary: OutboxEntry["summary"];
}

export type OfflineOpKind = Exclude<import("./db.js").OutboxEntry["kind"], undefined>;

export interface OfflineOpInput {
  kind: OfflineOpKind;
  opId?: string;
  payload: unknown;
  summary?: Partial<OutboxEntry["summary"]>;
}

interface OfflineState {
  online: boolean;
  /** True while the device has never reached the backend (catalog fallback active). */
  offlineMode: boolean;
  pendingCount: number;
  failedCount: number;
  syncing: boolean;
  lastSyncAt: string | null;
  history: OutboxEntry[];
  log: SyncLogEntry[];
  refresh: () => Promise<void>;
  recordOfflineSale: (input: OfflineSaleInput) => Promise<string>;
  recordOfflineOp: (input: OfflineOpInput) => Promise<string>;
  syncNow: () => Promise<{ synced: number; failed: number }>;
  retryFailed: () => Promise<void>;
  startWatchers: () => void;
}

let backoffMs = 5_000;
let backoffTimer: ReturnType<typeof setTimeout> | null = null;
// WP-015: startWatchers is reachable from every loadSession (bootstrap,
// 401 recovery, permission refresh) — one loop per page load, ever.
let watchersStarted = false;

function currentBackoff(): number {
  const value = backoffMs;
  backoffMs = Math.min(backoffMs * 2, 5 * 60_000);
  return value;
}

export const useOfflineStore = create<OfflineState>()((set, get) => ({
  online: navigator.onLine,
  offlineMode: false,
  pendingCount: 0,
  failedCount: 0,
  syncing: false,
  lastSyncAt: null,
  history: [],
  log: [],

  refresh: async () => {
    const entries = await listOutbox();
    set({
      pendingCount: entries.filter((e) => e.status === "pending").length,
      failedCount: entries.filter((e) => e.status === "failed").length,
      history: entries.slice(-100).reverse(),
    });
    set({ log: await readSyncLog(30) });
  },

  recordOfflineSale: async (input) => {
    // Sales recorded offline replay through the OFFLINE op surface (Phase 3):
    // allocation-aware, conflict-recorded — never dropped for oversell.
    return get().recordOfflineOp({
      kind: "sale",
      ...(input.opId && { opId: input.opId }),
      payload: input.payload,
      summary: input.summary,
    });
  },

  recordOfflineOp: async (input) => {
    await requestPersistentStorage();
    const clientSaleId = input.opId ?? crypto.randomUUID();
    const entry: OutboxEntry = {
      clientSaleId,
      status: "pending",
      kind: input.kind,
      offlineOrigin: true,
      payload: input.payload,
      invoiceNumber: null,
      recordedAt: new Date().toISOString(),
      syncedAt: null,
      attempts: 0,
      lastError: null,
      summary: {
        total: input.summary?.total ?? 0,
        itemCount: input.summary?.itemCount ?? 0,
        customerName: input.summary?.customerName ?? null,
      },
    };
    await putOutboxEntry(entry);
    await appendSyncLog({
      at: new Date().toISOString(),
      kind: "recorded_offline",
      clientSaleId,
      detail:
        input.kind === "sale"
          ? `Offline sale recorded — ৳${entry.summary.total.toFixed(2)}, ${entry.summary.itemCount} item(s)`
          : `Offline ${input.kind} recorded`,
    });
    // Terminal binding gates SYNC (allocations are terminal-scoped) — a
    // device that records offline while unbound can never replay until it
    // binds. Warn at record time so the cashier knows BEFORE reopening.
    if (getBoundTerminalId() === null) {
      await appendSyncLog({
        at: new Date().toISOString(),
        kind: "conflict",
        clientSaleId,
        detail:
          "This device has no bound terminal — sync requires one. Bind this computer in Settings → Hardware when back online.",
      });
    }
    await get().refresh();
    return clientSaleId;
  },

  syncNow: async () => {
    if (get().syncing || !navigator.onLine) return { synced: 0, failed: 0 };
    set({ syncing: true });
    let synced = 0;
    let failed = 0;
    try {
      const sessionReady = await bootstrapSession().then(() => true, () => false);
      if (!sessionReady) {
        set({ online: false, offlineMode: true });
        return { synced, failed };
      }
      const entries = (await listOutbox()).filter((e) => e.status === "pending");
      // Sequential replay preserves the order the sales were recorded in —
      // stock consumption on the server must match the register's history.
      for (const entry of entries) {
        try {
          let invoiceNumber: string | null = null;
          let conflictId: number | undefined;
          let conflictMessage: string | undefined;
          if (entry.offlineOrigin) {
            // Offline-originated op (Phase 3): allocation-aware application,
            // per-op results, conflicts recorded server-side for review.
            const opType =
              entry.kind === "sale" ? "sale.create" : (entry.kind as string);
            const res = await axios.post<{
              data: {
                results: {
                  opId: string;
                  status: string;
                  saleId?: number;
                  conflictId?: number;
                  conflictMessage?: string;
                  error?: string;
                }[];
              };
            }>("/offline/sync", {
              ops: [
                {
                  opId: entry.clientSaleId,
                  type: opType,
                  // The offline op contract wraps each op's domain payload —
                  // sale ops carry { sale: CreateSalePayload }, the same
                  // shape the LAN sync agent pushes.
                  payload:
                    opType === "sale.create"
                      ? { sale: entry.payload }
                      : entry.payload,
                },
              ],
            });
            const result = res.data?.data?.results?.[0];
            if (!result) throw new Error("The sync endpoint returned no result.");
            if (result.status === "failed") {
              const error = new Error(result.error ?? "The op was rejected.");
              (error as { response?: unknown }).response = { data: { message: result.error } };
              throw error;
            }
            conflictId = result.conflictId;
            conflictMessage = result.conflictMessage;
            void invoiceNumber;
          } else {
            const res = await axios.post<{
              data: { sale: { invoiceNumber: string } };
            }>("/sales", entry.payload as never);
            invoiceNumber = res.data?.data?.sale?.invoiceNumber ?? null;
          }
          entry.status = "synced";
          entry.syncedAt = new Date().toISOString();
          entry.invoiceNumber = invoiceNumber;
          if (conflictId !== undefined) entry.conflictId = conflictId;
          entry.attempts += 1;
          entry.lastError = null;
          delete entry.errorCode;
          await putOutboxEntry(entry);
          await appendSyncLog({
            at: new Date().toISOString(),
            kind: "sync_ok",
            clientSaleId: entry.clientSaleId,
            detail: `Synced — invoice ${entry.invoiceNumber ?? "(replayed)"}`,
          });
          synced += 1;
          backoffMs = 5_000; // success resets the backoff
          if (conflictId !== undefined) {
            await appendSyncLog({
              at: new Date().toISOString(),
              kind: "conflict",
              clientSaleId: entry.clientSaleId,
              detail: conflictMessage ?? "Applied, but flagged for manager review.",
            });
          }
        } catch (err) {
          entry.attempts += 1;
          if (isAxiosError(err) && !err.response) {
            // Network down again mid-sync — keep pending for the next round.
            entry.lastError = "Network unavailable during sync.";
            await putOutboxEntry(entry);
            break;
          }
          // The backend REJECTED the sale (stale price, deleted product,
          // stock conflict, offline-eligible validation) — a real conflict,
          // never retried. Requires manual review by the cashier/manager.
          entry.status = "failed";
          // A3-001: persist the machine code (retryFailed skips entries the
          // SURFACE_NOT_ACTIVE gate rejected — matching the English message
          // breaks as soon as a gate uses a custom wording).
          const errorCode = (
            err as { response?: { data?: { code?: string } } }
          )?.response?.data?.code;
          if (typeof errorCode === "string" && errorCode.length > 0) entry.errorCode = errorCode;
          else delete entry.errorCode;
          entry.lastError =
            (err as { response?: { data?: { message?: string } } })?.response?.data
              ?.message ?? "The sale was rejected by the server.";
          await putOutboxEntry(entry);
          await appendSyncLog({
            at: new Date().toISOString(),
            kind: "conflict",
            clientSaleId: entry.clientSaleId,
            detail: `REJECTED — ${entry.lastError} (৳${entry.summary.total.toFixed(2)} taken offline; review required)`,
          });
          failed += 1;
        }
      }
      if (synced > 0 || failed > 0) {
        set({ lastSyncAt: new Date().toISOString() });
      }
      // Synced sales decremented server-side stock; the grid and the
      // sell-units cache won't reflect it until refreshed (best-effort).
      if (synced > 0) {
        set({ online: true, offlineMode: false });
        void refreshStockAfterTransaction();
      }
    } finally {
      set({ syncing: false });
      await get().refresh();
    }
    return { synced, failed };
  },

  retryFailed: async () => {
    // A manager-facing retry: failed entries are conflicts, so this only
    // re-queues them as pending AFTER the cashier has had the chance to
    // adjust (e.g. re-pricing) — the payload is replayed as-is with the
    // SAME idempotency key, so nothing can duplicate.
    // WP-014 (refined per A3-001): mode-blocked entries (the business
    // switched to a model whose surface gate 403s this op) are skipped —
    // they can never succeed in this mode; re-queueing them loops forever.
    // Matched on the SURFACE_NOT_ACTIVE code; R3-002: legacy entries that
    // failed before the errorCode field existed still carry only the
    // English message — skip those too for this transition release.
    const entries = (await listOutbox()).filter(
      (e) =>
        e.status === "failed" &&
        e.errorCode !== "SURFACE_NOT_ACTIVE" &&
        !e.lastError?.includes("not active for the current operating model"),
    );
    for (const entry of entries) {
      entry.status = "pending";
      entry.lastError = "Manually re-queued after review.";
      await putOutboxEntry(entry);
    }
    await get().refresh();
    void get().syncNow();
  },

  startWatchers: () => {
    // WP-015: single-instance guard — every call added fresh listeners and
    // another backoff timer chain (stacked per mode switch / permission
    // change, since loadSession re-runs this). One loop per page load.
    if (watchersStarted) return;
    watchersStarted = true;
    // Reconnect + periodic retry with backoff. The engine never overlaps.
    const refreshGrants = async () => {
      // Phase 3: keep this terminal's offline allowances fresh WHILE online
      // so they are in place the moment the connection drops.
      try {
        const { prepareOffline } = await import("./allocations.js");
        // Lazy import keeps the offlineStore → catalog → offlineStore cycle
        // broken (the catalog hook module must not load statically here).
        const { readProductsCache } = await import(
          "@/features/products/hooks/useProducts.js"
        );
        const products = readProductsCache();
        const variantIds = products
          .flatMap((product) => product.variants.map((variant) => variant.id))
          .filter((id): id is number => typeof id === "number" && id > 0);
        if (variantIds.length === 0) return;
        await prepareOffline(variantIds);
        // P3 Phase 2 (D10): cache batch snapshots for batch-tracked variants
        // so offline batch selling carries real batch selection (sync
        // re-validates; a stale pick becomes a reviewable conflict).
        const batchVariantIds = products
          .filter((p) => p.trackingType === "batch")
          .flatMap((p) => p.variants.map((v) => v.id))
          .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0)
          .slice(0, 500);
        if (batchVariantIds.length > 0) {
          const { cacheVariantBatches } = await import("./catalog.js");
          type BatchList = {
            variantId: number;
            batches: {
              id: number;
              batchNumber: string;
              quantityRemaining: number;
              expiryDate: string | null;
              expiryStatus: "valid" | "expiring_soon" | "expired" | "no_expiry";
            }[];
          };
          const lists = await Promise.allSettled(
            batchVariantIds.map((variantId: number) =>
              axios
                .get<{
                  data: BatchList["batches"];
                }>(`variants/${variantId}/batches`)
                .then((res) => ({ variantId, batches: res.data.data ?? [] })),
            ),
          );
          const entries: BatchList[] = lists
            .filter((r): r is PromiseFulfilledResult<BatchList> => r.status === "fulfilled")
            .map((r) => r.value);
          if (entries.length > 0) await cacheVariantBatches(entries);
        }
        await appendSyncLog({
          at: new Date().toISOString(),
          kind: "recorded_offline",
          clientSaleId: "allocations",
          detail: `Offline allowances refreshed (${variantIds.length} variants).`,
        });
        await get().refresh();
      } catch {
        // Best effort — stale grants only ever UNDER-sell (the server
        // re-checks and flags overages at sync time).
      }
    };
    window.addEventListener("online", () => {
      set({ online: true });
      backoffTimer !== null && clearTimeout(backoffTimer);
      void get().syncNow().then(() => refreshGrants());
    });
    window.addEventListener("offline", () => set({ online: false, offlineMode: true }));
    if (get().online) void refreshGrants();
    const tick = () => {
      if (navigator.onLine && get().pendingCount > 0 && !get().syncing) {
        void get().syncNow();
      }
      if (navigator.onLine) {
        backoffTimer = setTimeout(tick, currentBackoff());
      } else {
        backoffTimer = setTimeout(tick, 15_000);
      }
    };
    backoffTimer = setTimeout(tick, 10_000);

    // Initial catch-up: replay anything recorded while offline.
    if (get().pendingCount > 0) void get().syncNow();
  },
}));

/** Convenience: read one entry for the review dialog. */
export async function getOfflineSale(clientSaleId: string) {
  return getOutboxEntry(clientSaleId);
}
