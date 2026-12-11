import { sql } from "drizzle-orm";
import { inventoryStock } from "../../db/schema/inventoryStock.js";

export const transferHeldStockQuantity = sql<number>`stock_transfer_held_quantity(${inventoryStock.id})`;

export const stockTolerance = 1e-8;

export function stockAvailability(onHand: number | null, expired: number, onlineReserved: number, cardReserved: number, transferReserved = 0) {
  const reserved = onlineReserved + cardReserved + transferReserved;
  const sellable = Math.max(0, Math.max(0, onHand ?? 0) - expired);
  return { reserved, sellable, available: Math.max(0, sellable - reserved) };
}
