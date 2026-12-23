import { destination } from "./continuity.js";
import { legacyPendingCount, listOutbox, registerScope } from "./db.js";
import { compareQueue, protect, queueCopy, unlock } from "./protection.js";

// listOutbox filters at read completion. Capture the initiating register too,
// so a session switch while IndexedDB or Web Crypto is busy cancels the action.
function counter() {
  const scope = registerScope("outbox");
  const target = destination();
  return {
    scope, target,
    verify() {
      if (scope !== registerScope("outbox") || target !== destination()) {
        throw Error("The counter changed. Check the active register and try again.");
      }
    },
  };
}

async function unsynced(active: ReturnType<typeof counter>) {
  const rows = await listOutbox();
  active.verify();
  return rows.filter(row => row.scope === active.scope && row.destination === active.target &&
    (row.status === "pending" || row.status === "failed"));
}

export async function exportUnsyncedSales(): Promise<Blob | null> {
  const active = counter();
  const rows = await unsynced(active);
  active.verify();
  return rows.length ? new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }) : null;
}

export async function assertRestoreReady(): Promise<void> {
  const active = counter();
  const [rows, legacy] = await Promise.all([unsynced(active), legacyPendingCount()]);
  active.verify();
  if (rows.length || legacy) throw Error("Sync or review all unsynced records before restoring a backup.");
}

export async function exportProtectedQueue(phrase: string) {
  const active = counter();
  const data = queueCopy(await listOutbox(), active.scope, active.target);
  const bytes = await protect(data, phrase, "queue");
  active.verify();
  return bytes;
}

export async function compareProtectedQueue(file: Blob, phrase: string) {
  const active = counter();
  if (file.size > 32 * 1024 * 1024 + 44) throw Error("Select a protected copy.");
  const data = await unlock(new Uint8Array(await file.arrayBuffer()), phrase, "queue");
  const result = compareQueue(data, await listOutbox(), active.scope, active.target);
  active.verify();
  return result;
}
