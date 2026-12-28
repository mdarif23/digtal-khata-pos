export type Shortage = {variantId: number; available: number};

export function stockShortage(body: {code?: string; details?: Partial<Shortage>; message?: string}): Shortage | undefined {
  const old = !body.code && typeof body.message === "string" &&
    /^Insufficient stock for variant (\d+)\. Available: (-?\d+(?:\.\d+)?)$/.exec(body.message);
  const data = body.code === "POS_STOCK_SHORTAGE" ? body.details :
    old ? {variantId: Number(old[1]),available: Number(old[2])} : undefined;
  const id = data?.variantId, count = data?.available;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof count !== "number" || !Number.isFinite(count)) return;
  return {variantId:id,available:Math.max(0,count)};
}

// Never replace a scan, a paginated list or a cashier's newer search.
export function idleCatalog(request: {q: string; scan: boolean; paged: boolean}, text: string) {
  return !request.scan && !request.paged && request.q === text;
}
