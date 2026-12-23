import { useOfflineStore } from "../offline/offlineStore.js";
export { assertRestoreReady, exportUnsyncedSales } from "../offline/queueRecovery.js";

export function useUnsyncedCount() {
  return useOfflineStore(state => state.pendingCount + state.failedCount);
}

// Failed records also block a restore, but a failed-only queue has never
// exposed a plaintext download from the backup settings page.
export function usePendingExportAvailable() {
  return useOfflineStore(state => state.pendingCount > 0);
}
