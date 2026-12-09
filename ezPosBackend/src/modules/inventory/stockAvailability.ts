export const stockTolerance = 1e-8;

export function stockAvailability(onHand: number | null, expired: number, onlineReserved: number, cardReserved: number) {
  const reserved = onlineReserved + cardReserved;
  const sellable = Math.max(0, Math.max(0, onHand ?? 0) - expired);
  return { reserved, sellable, available: Math.max(0, sellable - reserved) };
}
