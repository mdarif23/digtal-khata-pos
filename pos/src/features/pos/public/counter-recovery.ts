import { useOfflineStore } from "../offline/offlineStore.js";
export { prepareResume } from "../offline/resume.js";
export { compareProtectedQueue, exportProtectedQueue } from "../offline/queueRecovery.js";

export function counterRecoveryStatus() {
  const { online, checkingFailed, checkedAt, connection } = useOfflineStore.getState();
  return { online, checkingFailed, checkedAt, connection };
}
