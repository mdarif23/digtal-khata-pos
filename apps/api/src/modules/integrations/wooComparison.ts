// Shared by signed order updates and the read-only overnight comparison.
export function isWooDraft(status?: string) {
  return (
    typeof status === "string" &&
    ["checkout-draft", "draft", "auto-draft"].includes(status.toLowerCase())
  );
}

export function knownWooStatus(status?: string) {
  return (
    typeof status === "string" &&
    ["pending", "on-hold", "processing", "completed", "cancelled", "failed", "refunded"].includes(
      status.toLowerCase(),
    )
  );
}

export function matchesWooAmount(remote: unknown, expected: number | null) {
  return (
    typeof remote === "string" && /^\d{1,8}(\.\d{1,2})?$/.test(remote) && Number(remote) === expected
  );
}

export type LocalWooLine = { product: string | null; variation: string | null; quantity: number };
export type RemoteWooLine = { product_id?: number; variation_id?: number; quantity: number };

export function matchesWooLines(items: RemoteWooLine[] | undefined, lines: LocalWooLine[]) {
  if (!Array.isArray(items) || !lines.length) return false;
  const expected = new Map<string, number>();
  for (const item of lines) {
    if (!item.product) return false;
    const key = item.product + "/" + (item.variation || "0");
    expected.set(key, (expected.get(key) ?? 0) + item.quantity);
  }
  for (const item of items) {
    if (
      !item ||
      !Number.isSafeInteger(item.product_id) ||
      !Number.isSafeInteger(item.variation_id ?? 0) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1
    )
      return false;
    const key = item.product_id + "/" + (item.variation_id ?? 0);
    const remaining = expected.get(key);
    if (remaining === undefined || item.quantity > remaining) return false;
    expected.set(key, remaining - item.quantity);
  }
  return [...expected.values()].every((qty) => qty === 0);
}
