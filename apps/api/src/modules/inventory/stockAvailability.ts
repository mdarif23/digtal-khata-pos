import { sql } from "drizzle-orm";
import { inventoryStock } from "../../db/schema/inventoryStock.js";

export const transferHeldStockQuantity = sql<number>`stock_transfer_held_quantity(${inventoryStock.id})`;

export const stockTolerance = 1e-8;

// Inputs are base units for a single business, location and variant. The
// reserved column already includes both active online orders and shop grants.
// Channel limits cap a view of the free stock and do not consume it again.
export function freeStock(physical:number|null|undefined,eligible:number|undefined,held:number) {
  const stock=Number(physical??0);
  const free=Math.min(stock,eligible??stock)-held;
  return Number.isFinite(free) && held>=0 ? Math.max(0,free) : 0;
}

export function stockAvailability(onHand: number | null, expired: number, onlineReserved: number, cardReserved: number, transferReserved = 0) {
  const reserved = onlineReserved + cardReserved + transferReserved;
  const sellable = Math.max(0, Math.max(0, onHand ?? 0) - expired);
  return { reserved, sellable, available: Math.max(0, sellable - reserved) };
}
