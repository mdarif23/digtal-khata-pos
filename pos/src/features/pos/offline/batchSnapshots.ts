import api from "@/api/axios.js";
import type { CachedBatch } from "./catalog.js";

// Publish only when every request has completed for the same register.
// Empty lists clear previously available batches after a sell-out.
export async function fetchBatchSnapshots(ids: number[], sameRegister: () => boolean) {
  const seen = new Set<number>();
  const variants = [...new Set(ids)];
  const grouped = new Map(variants.map(id => [id, [] as CachedBatch[]]));
  for (let i = 0; i < variants.length; i += 250) {
    if (!sameRegister()) throw new Error("Register changed during batch refresh.");
    const variantIds = variants.slice(i, i + 250);
    const { data } = await api.post<{ data: (CachedBatch & { variantId: number })[] }>(
      "/variants/batch-snapshots", { variantIds },
    );
    if (!sameRegister() || !Array.isArray(data?.data)) throw new Error("Batch refresh interrupted.");
    const requested = new Set(variantIds);
    for (const { variantId, ...batch } of data.data) {
      if (!requested.has(variantId)) throw new Error("Unexpected batch variant.");
      if (!Number.isSafeInteger(batch.id) || batch.id<=0 || seen.has(batch.id)) throw new Error("Invalid or duplicate batch identity.");
      seen.add(batch.id);
      grouped.get(variantId)!.push(batch);
    }
  }
  return Array.from(grouped, ([variantId, batches]) => ({ variantId, batches }));
}
