import { useOfflineStore, type OfflineOpInput } from "../offline/offlineStore.js";

export const isRegisterOnline = () => useOfflineStore.getState().online;

export function recordDrawerOperation(input: Pick<OfflineOpInput, "payload" | "summary"> & {
  kind: "drawer.open" | "drawer.movement" | "drawer.close";
}) {
  return useOfflineStore.getState().recordOfflineOp(input);
}
