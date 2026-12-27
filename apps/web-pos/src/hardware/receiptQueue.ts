// Serialize automatic dispatch across mounted dialogs. Keep only opaque IDs
// in storage. Once dispatch starts, only an explicit copy may repeat the job.
const historyKey = "ezpos.receipts.attempted.v1";
const recent = new Set<string>();
let tail = Promise.resolve();

async function claim(key:string) {
  if (recent.has(key)) return false;
  recent.add(key);
  if (recent.size > 512) recent.delete(recent.values().next().value!);
  if (!globalThis.crypto?.subtle) return true;
  try {
    const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
    const id = Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,"0")).join("");
    const reserve = () => {
      const saved:unknown=JSON.parse(localStorage.getItem(historyKey)??"[]");
      const seen=Array.isArray(saved)?saved.filter(v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v)):[];
      if(seen.includes(id))return false;
      localStorage.setItem(historyKey,JSON.stringify([...seen.slice(-511),id]));
      return true;
    };
    return navigator.locks ? await navigator.locks.request(historyKey,reserve) : reserve();
  } catch {
    // Private browsing or storage quota. The in-memory guard remains active.
    return true;
  }
}

export function queueReceipt(key:string, dispatch:()=>Promise<boolean>) {
  const result=tail.then(async()=>await claim(key) ? dispatch() : false);
  tail=result.then(()=>undefined,()=>undefined);
  return result;
}

// The success dialog, receipt preview and F7 shortcut each mount their own
// hook. Reserve the sale before an automatic job waits its turn in the queue.
const inFlight = new Set<string>();
export async function dispatchReceipt(key: string, automatic: boolean, dispatch: () => Promise<boolean>) {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  try {
    return await (automatic ? queueReceipt(key, dispatch) : dispatch());
  } finally {
    inFlight.delete(key);
  }
}
