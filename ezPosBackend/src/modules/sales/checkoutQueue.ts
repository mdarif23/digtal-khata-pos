// Competing sales of a popular SKU should wait outside the connection pool.
// This is local admission control only. PostgreSQL still locks stock and
// validates every sale across API processes, web orders and offline replay.
const latestSale = new Map<number, Promise<void>>();
const bulkReads = new Map<number, Promise<void>>();
const tails = new Map<string, Promise<void>>();

export async function runCheckout<T>(
  businessId: number,
  variantIds: readonly number[],
  transaction: () => Promise<T>,
): Promise<T> {
  const keys = [...new Set(variantIds)].map(id => businessId + ":" + id);
  const predecessors = new Set<Promise<void>>();
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  latestSale.set(businessId, done);
  // Register the entire cart synchronously so overlapping carts always
  // agree on order, including a pair presented in reverse item order.
  for (const key of keys) {
    const previous = tails.get(key);
    if (previous) predecessors.add(previous);
    tails.set(key, done);
  }
  try {
    if (predecessors.size) await Promise.all(predecessors);
    return await transaction();
  } finally {
    for (const key of keys) if (tails.get(key) === done) tails.delete(key);
    if (latestSale.get(businessId) === done) latestSale.delete(businessId);
    release();
  }
}

// Unpaginated history, receiving and product lists can each materialize
// megabytes on the API thread. Admit one per merchant at a time. At each
// boundary let the current checkout batch progress, with a bounded grace
// period so sustained checkout traffic cannot starve the next reader.
export async function readBulkList<T>(businessId: number, read: () => Promise<T>): Promise<T> {
  const previous = bulkReads.get(businessId);
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  bulkReads.set(businessId, done);
  try {
    if (previous) await previous;
    const sale = latestSale.get(businessId);
    if (sale) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([sale, new Promise<void>(resolve => { timer = setTimeout(resolve, 350); })]);
      } finally {
        clearTimeout(timer);
      }
    }
    return await read();
  } finally {
    if (bulkReads.get(businessId) === done) bulkReads.delete(businessId);
    release();
  }
}
