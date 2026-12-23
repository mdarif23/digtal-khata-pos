import { useOfflineStore } from "../offline/offlineStore.js";
export { fresh, checkOfflineReady, type Connection } from "../offline/continuity.js";

type CounterStatus = Pick<ReturnType<typeof useOfflineStore.getState>,
  "connection" | "checkedAt" | "checkingFailed" | "pendingCount" | "failedCount">;

export function useCounterStatus<T>(select: (status: CounterStatus) => T) {
  return useOfflineStore(({ connection, checkedAt, checkingFailed, pendingCount, failedCount }) =>
    select({ connection, checkedAt, checkingFailed, pendingCount, failedCount }));
}
