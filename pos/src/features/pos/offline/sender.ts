import { openDb, STORE_CART } from "./db.js";

// Modern browsers release the lock automatically on tab close. Some LAN
// deployments do not have Web Locks. Serialize claims there in IndexedDB.
export async function withSender<T>(
  scope: string, send: (owns: () => Promise<boolean>) => Promise<T>,
): Promise<T | undefined> {
  const name = "ezpos:sender:" + scope;
  if (navigator.locks?.request) {
    return navigator.locks.request(name, { ifAvailable: true }, lock =>
      lock ? send(async () => true) : undefined);
  }

  const owner = crypto.randomUUID();
  const db = await openDb();
  function lease(action: "claim" | "renew" | "release") {
    return new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE_CART, "readwrite");
      const store = tx.objectStore(STORE_CART);
      const current = store.get(name);
      let acquired = false;
      tx.oncomplete = () => resolve(acquired);
      tx.onabort = () => reject(tx.error ?? new Error("Cannot check the register sender."));
      current.onsuccess = () => {
        const row = current.result;
        const now = Date.now();
        if (action === "claim" ? row?.expires > now : row?.owner !== owner) return;
        if (action === "release") store.delete(name);
        else {
          store.put({ scope: name, owner, expires: now + 60_000 });
          acquired = true;
        }
      };
    });
  }
  if (!await lease("claim")) return;
  const renew = () => lease("renew").catch(() => false);
  const heartbeat = setInterval(() => void renew(), 15_000);
  try {
    return await send(renew);
  } finally {
    clearInterval(heartbeat);
    await lease("release").catch(() => undefined);
  }
}
