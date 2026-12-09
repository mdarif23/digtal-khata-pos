import type { StockLot } from "./replenishment.calculations.js";

export function transferableSurplus(input: {
  available: number; draftUnits: number; sourceDemand: readonly number[]; safetyUnits: number;
  today: string; arrival: string; protectionEnd: string; lots: readonly StockLot[]; serialReconciled: boolean;
}) {
  if (!input.serialReconciled) return 0;
  const liveLots = input.lots.filter((lot) => lot.expiryDate === null || lot.expiryDate >= input.today);
  const firstUnsafe = liveLots.findIndex((lot) => !lot.expiryKnown ||
    (lot.expiryDate !== null && lot.expiryDate < (input.protectionEnd > input.arrival ? input.protectionEnd : input.arrival)));
  // The shipping workflow picks earliest-expiring batches first.
  const safePrefix = (firstUnsafe < 0 ? liveLots : liveLots.slice(0, firstUnsafe))
    .reduce((sum, lot) => sum + lot.quantity, 0);
  const demand = input.sourceDemand.reduce((sum, units) => sum + units, 0);
  const expiring = liveLots.filter((lot) => lot.expiryDate !== null && lot.expiryDate < input.protectionEnd)
    .reduce((sum, lot) => sum + lot.quantity, 0);
  return Math.max(0, Math.floor(Math.min(safePrefix, input.available - demand - input.safetyUnits - expiring - input.draftUnits) + 1e-8));
}

export function transferNeed(days: readonly { unmet: number; ending: number }[], transitDays: number, safetyUnits: number, pending: number) {
  const reachable = days.slice(transitDays);
  if (reachable.length === 0) return 0;
  const unmet = reachable.reduce((sum, day) => sum + day.unmet, 0);
  return Math.max(0, Math.ceil(unmet + Math.max(0, safetyUnits - reachable.at(-1)!.ending) - pending - 1e-8));
}
