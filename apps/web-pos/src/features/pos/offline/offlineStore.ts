import { withSender } from "./sender.js";
import {forgetResume} from "./resume.js";
import {checkOfflineReady,destination,sameCounter,type Connection} from "./continuity.js";
import { create } from "zustand";
import { isAxiosError } from "axios";
import axios, { bootstrapSession, getBoundTerminalId, isOfflineFallbackActive, onStoreServer, publicApi } from "../../../api/axios.js";
import { refreshStockAfterTransaction } from "../stores/useSalesStore.js";
import {
  appendSyncLog,
  getOutboxEntry,
  listOutbox,
  legacyPendingCount,
  putOutboxEntry,
  readSyncLog,
  registerScope,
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
  demand: import("./allocations.js").OfflineDemand[];
  opId?: string;
  payload: unknown; // CreateSalePayload
  summary: OutboxEntry["summary"];
}

export type OfflineOpKind = Exclude<import("./db.js").OutboxEntry["kind"], undefined>;

export interface OfflineOpInput {
  demand?: OfflineSaleInput["demand"];
  kind: OfflineOpKind;
  opId?: string;
  payload: unknown;
  summary?: Partial<OutboxEntry["summary"]>;
}

interface OfflineState {
  connection:Connection|null;
  checkedAt:number|null;
  checkingFailed:boolean;
  online: boolean;
  /** True while the device has never reached the backend (catalog fallback active). */
  offlineMode: boolean;
  pendingCount: number;
  failedCount: number;
  legacyCount: number;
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
  connection:null,checkedAt:null,checkingFailed:false,
  offlineMode: false,
  pendingCount: 0,
  failedCount: 0,
  legacyCount: 0,
  syncing: false,
  lastSyncAt: null,
  history: [],
  log: [],

  refresh: async () => {
    const scope = registerScope("outbox");
    const target = destination();
    const [rows, legacyCount, logs] = await Promise.all([listOutbox(), legacyPendingCount(), readSyncLog(30)]);
    if (scope !== registerScope("outbox") || target !== destination()) return;
    const entries = rows.filter(row => row.destination === target);
    set({
      pendingCount: entries.filter((e) => e.status === "pending").length,
      failedCount: entries.filter((e) => e.status === "failed").length,
      legacyCount,
      history: entries.slice(-100).reverse(),
    });
    set({ log: logs.filter(row => !row.destination || row.destination === target) });
  },

  recordOfflineSale: async (input) => {
    // Sales recorded offline replay through the OFFLINE op surface (Phase 3):
    // allocation-aware, conflict-recorded — never dropped for oversell.
    return get().recordOfflineOp({
      kind: "sale",
      demand: input.demand,
      ...(input.opId && { opId: input.opId }),
      payload: input.payload,
      summary: input.summary,
    });
  },

  recordOfflineOp: async (input) => {
    const originalScope=registerScope("outbox");
    const originalDestination=destination();
    if(input.kind==="sale"){
      await checkOfflineReady(get().connection);
    }
    await requestPersistentStorage();
    if(originalScope!==registerScope("outbox") || originalDestination!==destination()) throw new Error("Recheck the active counter.");
    const clientSaleId = input.opId ?? crypto.randomUUID();
    const entry: OutboxEntry = {
      version: 1, scope: originalScope, destination: originalDestination,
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
    if (input.kind === "sale") {
      const { reserveOfflineSale } = await import("./allocations.js");
      await reserveOfflineSale(entry, input.demand ?? []);
    } else {
      await putOutboxEntry(entry);
    }
    await appendSyncLog({
      scope: originalScope, destination: originalDestination,
      at: new Date().toISOString(),
      kind: "recorded_offline",
      clientSaleId,
      detail:
        input.kind === "sale"
          ? `Offline sale recorded — ৳${entry.summary.total.toFixed(2)}, ${entry.summary.itemCount} item(s)`
          : `Offline ${input.kind} recorded`,
    }).catch(() => undefined);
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
    await get().refresh().catch(() => undefined);
    return clientSaleId;
  },

  syncNow: async () => {
    if (get().syncing || !get().online) return { synced: 0, failed: 0 };
    set({ syncing: true });
    const scope = registerScope("outbox");
    const target = destination();
    const current = () => scope === registerScope("outbox") && target === destination();
    try {
      return await withSender(scope, async (owns) => {
        let synced = 0;
        let failed = 0;
        const sessionReady = await bootstrapSession().then(() => true, () => false);
        if (!sessionReady) {
          set({ online: false, offlineMode: true });
          return { synced, failed };
        }
        if (!current()) return { synced, failed };
        const entries = (await listOutbox()).filter((e) => e.status === "pending");
        // Sequential replay preserves the order the sales were recorded in —
        // stock consumption on the server must match the register's history.
        for (const entry of entries) {
          if (!await owns() || !current() || entry.scope !== scope) break;
          if (entry.version !== undefined && entry.version !== 1) break;
          // Another endpoint may use the same numeric IDs. Leave its new
          // records untouched and keep old unassigned work in manual review.
          if (!entry.destination || (entry.version === 1 && entry.destination !== target)) continue;
          if(entry.destination!==target){
            entry.status="failed";
            entry.lastError="Verify the original destination before retrying. The sale has been preserved.";
            entry.errorCode="CHECK_DESTINATION";
            await putOutboxEntry(entry);
            failed++;
            continue;
          }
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
                    invoiceNumber?:string;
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
              if (!await owns() || !current()) break;
              if (!result || result.opId !== entry.clientSaleId || res.data.data.results.length !== 1 ||
                !["applied", "duplicate", "failed"].includes(result.status) ||
                (entry.version === 1 && opType === "sale.create" && result.status !== "failed" &&
                  (!Number.isSafeInteger(result.saleId) || !(Number(result.saleId) > 0) || !result.invoiceNumber?.trim()))) {
                // The original operation may have committed. Retry its key,
                // never mark another operation's acknowledgement as success.
                entry.attempts += 1;
                entry.lastError = "Unconfirmed sync response. Waiting to verify the same operation.";
                await putOutboxEntry(entry);
                break;
              }
              if (result.status === "failed") {
                const error = new Error(result.error ?? "The op was rejected.");
                (error as { response?: unknown }).response = { data: { message: result.error } };
                throw error;
              }
              conflictId = result.conflictId;
              conflictMessage = result.conflictMessage;
              invoiceNumber=result.invoiceNumber??null;
              if(result.saleId) entry.serverSaleId=result.saleId;
            } else {
              const res = await axios.post<{
                data: { sale: { invoiceNumber: string } };
              }>("/sales", entry.payload as never);
              if (!await owns() || !current()) break;
              invoiceNumber = res.data?.data?.sale?.invoiceNumber ?? null;
              if (!invoiceNumber) {
                entry.attempts += 1;
                entry.lastError = "Missing receipt. Waiting for confirmation.";
                await putOutboxEntry(entry);
                break;
              }
            }
            entry.status = "synced";
            entry.syncedAt = new Date().toISOString();
            entry.invoiceNumber = invoiceNumber;
            if (conflictId !== undefined) entry.conflictId = conflictId;
            entry.attempts += 1;
            entry.lastError = null;
            delete entry.errorCode;
            await putOutboxEntry(entry);
            await appendSyncLog({ scope, destination: target,
              at: new Date().toISOString(),
              kind: "sync_ok",
              clientSaleId: entry.clientSaleId,
              detail: `Synced — invoice ${entry.invoiceNumber ?? "(replayed)"}`,
            }).catch(() => undefined);
            synced += 1;
            backoffMs = 5_000; // success resets the backoff
            if (conflictId !== undefined) {
              await appendSyncLog({ scope, destination: target,
                at: new Date().toISOString(),
                kind: "conflict",
                clientSaleId: entry.clientSaleId,
                detail: conflictMessage ?? "Applied, but flagged for manager review.",
              }).catch(() => undefined);
            }
          } catch (err) {
            if (!await owns() || !current()) break;
            entry.status = "pending";
            entry.attempts += 1;
            if (!(err as { response?: unknown })?.response || (isAxiosError(err) && [401, 408, 425, 429, 500, 502, 503, 504].includes(err.response?.status ?? 0))) {
              // Network down again mid-sync — keep pending for the next round.
              entry.lastError = "Sync interrupted. Retrying the same operation when available.";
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
            await appendSyncLog({ scope, destination: target,
              at: new Date().toISOString(),
              kind: "conflict",
              clientSaleId: entry.clientSaleId,
              detail: `REJECTED — ${entry.lastError} (৳${entry.summary.total.toFixed(2)} taken offline; review required)`,
            }).catch(() => undefined);
            failed += 1;
          }
        }
        if (!current()) return { synced, failed };
        if (synced > 0 || failed > 0) {
          set({ lastSyncAt: new Date().toISOString() });
        }
        // Synced sales decremented server-side stock; the grid and the
        // sell-units cache won't reflect it until refreshed (best-effort).
        if (synced > 0) {
          set({ online: true, offlineMode: false });
          void refreshStockAfterTransaction();
        }
        return { synced, failed };
      }) ?? { synced: 0, failed: 0 };
    } finally {
      set({ syncing: false });
      await get().refresh();
    }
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
    const scope = registerScope("outbox");
    const target = destination();
    await withSender(scope, async owns => {
      const entries = (await listOutbox()).filter(e =>
        e.status === "failed" && (e.version === undefined || e.version === 1) &&
        e.errorCode !== "SURFACE_NOT_ACTIVE" && e.destination === target &&
        !e.lastError?.includes("not active for the current operating model"));
      for (const entry of entries) {
        if (!await owns() || entry.scope !== scope || scope !== registerScope("outbox") || target !== destination()) break;
        entry.status = "pending";
        entry.lastError = "Manually re-queued after review.";
        await putOutboxEntry(entry);
      }
    });
    await get().refresh();
    void get().syncNow();
  },

  startWatchers: () => {
    // WP-015: single-instance guard — every call added fresh listeners and
    // another backoff timer chain (stacked per mode switch / permission
    // change, since loadSession re-runs this). One loop per page load.
    if (watchersStarted) {
      set({ history: [], log: [], pendingCount: 0, failedCount: 0, legacyCount: 0 });
      void get().refresh().catch(() => undefined);
      return;
    }
    watchersStarted = true;
    void get().refresh().catch(() => undefined);
    // Reconnect + periodic retry with backoff. The engine never overlaps.
    let preparing = false;
    let queued = false;
    let prepared = "";
    let renewAt = Infinity;
    const refreshGrants = async (force = true) => {
      if (getBoundTerminalId() === null) return;
      if (preparing) {
        queued = true;
        return;
      }
      preparing = true;
      // Phase 3: keep this terminal's offline allowances fresh WHILE online
      // so they are in place the moment the connection drops.
      try {
        const { prepareOffline, describeAllowances } = await import("./allocations.js");
        // Lazy import keeps the offlineStore → catalog → offlineStore cycle
        // broken (the catalog hook module must not load statically here).
        const { readPreparedProducts } = await import(
          "@/features/products/public/prepared-catalog.js"
        );
        const products = readPreparedProducts();
        const variantIds = products
          .flatMap((product) => product.variants.map((variant) => variant.id))
          .filter((id): id is number => typeof id === "number" && id > 0);
        if (variantIds.length === 0) return;
        const scope = registerScope("grants");
        const version = scope + ":" + variantIds.join(",");
        if (!force && prepared === version && Date.now() < renewAt) return;
        const grants = await prepareOffline(variantIds);
        if (scope !== registerScope("grants")) return;
        const firstExpiry = grants.reduce((time, grant) => Math.min(time, Date.parse(grant.expiresAt)), Infinity);
        const renewal = Number.isFinite(firstExpiry) ? firstExpiry - 5 * 60_000 : Date.now() + 300_000;
        // P3 Phase 2 (D10): cache batch snapshots for batch-tracked variants
        // so offline batch selling carries real batch selection (sync
        // re-validates; a stale pick becomes a reviewable conflict).
        const batchVariantIds = products
          .filter((p) => p.trackingType === "batch")
          .flatMap((p) => p.variants.map((v) => v.id))
          .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0);
        if (batchVariantIds.length > 0) {
          const { cacheVariantBatches } = await import("./catalog.js");
          const { fetchBatchSnapshots } = await import("./batchSnapshots.js");
          const entries = await fetchBatchSnapshots(batchVariantIds, () => scope === registerScope("grants"));
          if (scope !== registerScope("grants")) return;
          await cacheVariantBatches(entries);
        }
        if (scope !== registerScope("grants")) return;
        prepared = version;
        renewAt = Math.max(Date.now() + 60_000, renewal);
        await appendSyncLog({
          at: new Date().toISOString(),
          kind: "recorded_offline",
          clientSaleId: "allocations",
          detail: describeAllowances(grants, variantIds, onStoreServer()),
        });
        await get().refresh();
      } catch {
        // A failed page or batch snapshot must not postpone the next attempt until expiry.
        renewAt = Date.now() + 60_000;
      } finally {
        preparing = false;
        if (queued) {
          queued = false;
          if (get().online) void refreshGrants();
        }
      }
    };
    let lastCheckedScope = "";
    let nextCheck = 0;
    let checkingReservations = false;
    // A healthy counter can have no prepared products for hours. Reconcile on
    // its existing heartbeat, independently of grant refresh and sales replay.
    const checkReservations = async (scope: string, target: string) => {
      const key = scope + "/" + target;
      if (checkingReservations || (key === lastCheckedScope && performance.now() < nextCheck)) return;
      checkingReservations = true;
      try {
        const { releaseExpiredReservations } = await import("./allocations.js");
        if (!get().online || get().syncing || scope !== registerScope("outbox") || target !== destination()) return;
        await releaseExpiredReservations();
        lastCheckedScope = key;
        nextCheck = performance.now() + 60_000;
      } catch {
        // Keep the hold and retry on the next healthy probe. A cleanup error
        // must not switch a connected cashier into offline payment mode.
      } finally {
        checkingReservations = false;
      }
    };
    let failures=0,successes=0,probing=false;
    const probe=async()=>{
      if(probing)return;
      probing=true;
      const scope=registerScope("outbox");
      const target=destination();
      const previous=get().connection;
      if(previous && (scope!==previous.checkedScope || target!==previous.checkedDestination)){
        failures=successes=0;
        set({connection:null,checkedAt:null,checkingFailed:true});
      }
      try{
        if(onStoreServer()&&isOfflineFallbackActive()){
          await publicApi.get("/store/profile",{timeout:3500});
          // Explicit sign in before replaying any locally saved operations.
          set({connection:null,checkingFailed:true,online:false,offlineMode:true});
          window.location.replace("/?store-login");
          return;
        }
        await bootstrapSession();
        const receivedAt=Date.now();
        const {data:{data}}=await axios.get<{data:Connection}>("/sync/operations",{timeout:3500});
        if(!navigator.onLine || registerScope("outbox")!==scope || target!==destination())return;
        if(!data?.canSell || !data.ready || !sameCounter(data,scope))forgetResume();
        if(!data?.ready || !sameCounter(data,scope)){
          successes=0;
          set({connection:null,checkingFailed:true,online:false,offlineMode:true});
          return;
        }
        failures=0;
        successes++;
        const recovered=get().online || successes>=2;
        set({connection:{...data,receivedAt,checkedScope:scope,checkedDestination:target},checkedAt:Date.now(),checkingFailed:false,online:recovered,offlineMode:!recovered});
        if(recovered && successes===2) void get().syncNow().then(()=>refreshGrants());
        if (recovered && !get().syncing) void checkReservations(scope, target);
      }catch(error){
        successes=0;
        if(scope!==registerScope("outbox")) return;
        const refused=isAxiosError(error) && !!error.response;
        if(refused && [401,403].includes(error.response!.status))forgetResume();
        if(refused || ++failures>=2) set({checkingFailed:true,online:false,offlineMode:true,...(refused?{connection:null}:{})});
        else set({checkingFailed:true});
      }finally{probing=false;}
    };
    window.addEventListener("online",()=>void probe());
    window.addEventListener("offline", () => {
      // Loss of connectivity stops online quoting immediately. Keep the
      // verified register identity for the offline eligibility checks.
      successes = 0;
      set({ online: false, offlineMode: true, checkingFailed: true });
    });
    window.setInterval(()=>void probe(),15000);
    void probe();
    window.addEventListener("ezpos:catalog-ready", () => {
      if (get().online) void refreshGrants(false);
    });
    if (get().online) void refreshGrants();
    const tick = () => {
      if (get().online && get().pendingCount > 0 && !get().syncing) {
        void get().syncNow().then(() => refreshGrants());
      }
      if (get().online) {
        if (!get().pendingCount && Date.now() >= renewAt) void refreshGrants(false);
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
