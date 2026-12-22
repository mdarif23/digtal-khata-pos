import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { checkSelectedStock } from "../auth/stockChoices.js";
import type { CreateSalePayload } from "./schemas/sales.schema.js";
import { db } from "../../db/schema/index.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { posCardStockHolds } from "../../db/schema/posCardCheckouts.js";
import type { Tx } from "../../services/audit.js";
import { ConflictError } from "../../utils/handleError.js";
import { freeStock, transferHeldStockQuantity } from "../inventory/stockAvailability.js";
import { readEligibleStock } from "../inventory/batchAvailability.js";

export const cardHeldStockQuantity = sql<number>`pos_card_held_quantity(${inventoryStock.id})`;
export const browserHeldStockQuantity = sql<number>`browser_held_quantity(${inventoryStock.id})`;
export const nonBrowserReservations = sql<number>`coalesce(${inventoryStock.reservedQuantity}, 0) + ${cardHeldStockQuantity} + ${transferHeldStockQuantity}`;
export const totalReservedStockQuantity = sql<number>`(${nonBrowserReservations} + ${browserHeldStockQuantity})`;

export async function reserveCardStockInTx(
  tx: Tx,
  input: {
    businessId: number;
    locationId: number;
    checkoutId: string;
    expiresAt: Date;
    demand: ReadonlyMap<number, number>;
    selected: CreateSalePayload["items"];
  },
) {
  const { businessId, locationId, checkoutId, expiresAt, demand } = input;
  if (!demand.size) return;
  const stock = await tx.select({
    id: inventoryStock.id,
    variantId: inventoryStock.variantId,
    quantity: inventoryStock.quantity,
    reserved: inventoryStock.reservedQuantity,
  }).from(inventoryStock).where(and(
    eq(inventoryStock.businessId, businessId),
    eq(inventoryStock.locationId, locationId),
    inArray(inventoryStock.variantId, [...demand.keys()]),
  )).orderBy(asc(inventoryStock.id)).for("update");

  // Read holds after locking stock. A concurrent checkout may have committed
  // a hold while this transaction was waiting for the stock row.
  const held = await tx.select({ id: inventoryStock.id, quantity: sql<number>`${cardHeldStockQuantity} + ${transferHeldStockQuantity} + ${browserHeldStockQuantity}` })
    .from(inventoryStock).where(inArray(inventoryStock.id, stock.map((row) => row.id)));
  const heldByStock = new Map(held.map((row) => [row.id, row.quantity]));
  const byVariant = new Map(stock.map((row) => [row.variantId, row]));
  const eligibleStock = await readEligibleStock(tx, businessId, locationId, [...demand.keys()], true);
  const rows = [...demand].map(([variantId, quantity]) => {
    const row = byVariant.get(variantId);
    const available = freeStock(row?.quantity,eligibleStock.get(variantId),
      Number(row?.reserved ?? 0)+Number(heldByStock.get(row?.id ?? 0) ?? 0));
    if (!row || available + 1e-8 < quantity) {
      throw new ConflictError(`Insufficient available stock for variant ${variantId}. Refresh the cart before taking payment.`);
    }
    return { businessId, checkoutId, stockId: row.id, quantity, expiresAt };
  });
  // Pricing ran in a separate transaction. A concurrent sale or payment
  // can claim the exact serial or lot while variant stock is still available.
  for (const item of input.selected) {
    // A tracked variant has one line. Reserve its validated base demand.
    await checkSelectedStock(tx,businessId,locationId,{...item,quantity:demand.get(item.variantId) ?? item.quantity});
  }
  await tx.insert(posCardStockHolds).values(rows);
}

export async function releaseCardStockInTx(tx: Tx, businessId: number, checkoutId: string) {
  await tx.delete(posCardStockHolds).where(and(
    eq(posCardStockHolds.businessId, businessId),
    eq(posCardStockHolds.checkoutId, checkoutId),
  ));
}

export async function sweepExpiredCardHolds(now: Date) {
  // Holds stop counting at their expiry timestamp even with jobs disabled.
  await db.delete(posCardStockHolds).where(lte(posCardStockHolds.expiresAt, now));
}
