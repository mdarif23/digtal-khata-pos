import type { StockLot } from "./replenishment.calculations.js";

export type AllocationLane = { enabled: boolean; minimumQuantity: number; maximumQuantity: number | null };

export function planStockBalance(outlets: { id: number; excess: number; shortage: number; urgency?: number }[],
  laneFor?: (fromId: number, toId: number) => AllocationLane | undefined) {
  const sources = outlets.filter((row) => Number.isFinite(row.excess) && row.excess >= 1 && row.shortage < 1)
    .map((row) => ({ id: row.id, units: Math.floor(row.excess) }))
    .sort((a, b) => b.units - a.units || a.id - b.id);
  const targets = outlets.filter((row) => Number.isFinite(row.shortage) && row.shortage >= 1)
    .map((row) => ({ id: row.id, units: Math.floor(row.shortage), urgency: Number.isFinite(row.urgency) ? row.urgency! : 0 }))
    .sort((a, b) => a.urgency - b.urgency || a.id - b.id);
  const proposals = new Map<string, { fromId: number; toId: number; quantity: number }>();
  let supply = sources.reduce((sum, source) => sum + source.units, 0);
  function allocate(targetId: number, units: number) {
    const requested = units;
    for (const source of sources) {
      if (units <= 0) break;
      if (!source.units) continue;
      const lane = laneFor?.(source.id, targetId);
      if (lane && !lane.enabled) continue;
      const key = `${source.id}:${targetId}`;
      const existing = proposals.get(key);
      const allocated = existing?.quantity ?? 0;
      const capacity = lane?.maximumQuantity == null ? Infinity : Math.floor(lane.maximumQuantity) - allocated;
      const quantity = Math.min(source.units, units, capacity);
      if (quantity <= 0 || allocated + quantity < (lane?.minimumQuantity ?? 0)) continue;
      proposals.set(key, { fromId: source.id, toId: targetId, quantity: allocated + quantity });
      source.units -= quantity;
      units -= quantity;
      supply -= quantity;
    }
    return requested - units;
  }
  for (const urgency of new Set(targets.map((target) => target.urgency))) {
    if (supply === 0) break;
    const tier = targets.filter((target) => target.urgency === urgency);
    const totalNeed = tier.reduce((sum, target) => sum + target.units, 0);
    const budget = Math.min(totalNeed, supply);
    const allocations = tier.map((target) => {
      const share = budget * (target.units / totalNeed);
      const units = Math.min(target.units, Math.floor(share));
      return { id: target.id, units, need: target.units, remainder: share - units };
    }).sort((a, b) => b.remainder - a.remainder || a.id - b.id);
    let roundingBalance = budget - allocations.reduce((sum, target) => sum + target.units, 0);
    for (const target of allocations) {
      if (roundingBalance > 0 && target.units < target.need) {
        target.units++;
        roundingBalance--;
      }
      target.need -= allocate(target.id, target.units);
    }
    if (laneFor) for (const target of allocations) allocate(target.id, target.need);
  }
  return [...proposals.values()];
}

export function transferableSurplus(input: {
  available: number; draftUnits: number; sourceDemand: readonly number[]; safetyUnits: number;
  today: string; arrival: string; protectionEnd: string; lots: readonly StockLot[]; serialReconciled: boolean;
}) {
  if (!input.serialReconciled) return 0;
  const liveLots = input.lots.filter((lot) => lot.expiryDate === null || lot.expiryDate >= input.today);
  const minimumExpiry = input.protectionEnd > input.arrival ? input.protectionEnd : input.arrival;
  const dispatchLots = liveLots.filter((lot) => lot.expiryDate === null || lot.expiryDate >= input.arrival);
  const firstUnsafe = dispatchLots.findIndex((lot) => !lot.expiryKnown || (lot.expiryDate !== null && lot.expiryDate < minimumExpiry));
  const safeSupply = (firstUnsafe < 0 ? dispatchLots : dispatchLots.slice(0, firstUnsafe))
    .reduce((sum, lot) => sum + lot.quantity, 0);
  const demand = input.sourceDemand.reduce((sum, units) => sum + units, 0);
  const expiring = liveLots.filter((lot) => lot.expiryDate !== null && lot.expiryDate < input.protectionEnd)
    .reduce((sum, lot) => sum + lot.quantity, 0);
  return Math.max(0, Math.floor(Math.min(safeSupply, input.available - demand - input.safetyUnits - expiring - input.draftUnits) + 1e-8));
}

export function transferNeed(days: readonly { unmet: number; ending: number }[], transitDays: number, safetyUnits: number, pending: number) {
  const reachable = days.slice(transitDays);
  if (reachable.length === 0) return 0;
  const unmet = reachable.reduce((sum, day) => sum + day.unmet, 0);
  return Math.max(0, Math.ceil(unmet + Math.max(0, safetyUnits - reachable.at(-1)!.ending) - pending - 1e-8));
}
