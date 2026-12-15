import { and, eq, inArray, sql } from "drizzle-orm";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import type { Tx } from "../../services/audit.js";
import { ConflictError } from "../../utils/handleError.js";
import { browserHeldStockQuantity, cardHeldStockQuantity } from "../sales/posCardStockHolds.js";
import { readEligibleStock } from "./batchAvailability.js";
import { stockTolerance, transferHeldStockQuantity } from "./stockAvailability.js";

// Call after locking stock in ascending ID order. This second read must see
// reservations committed by a competing checkout while we waited for a lock.
// Only the invoice being fulfilled may spend its own active reservation.
export async function protectOtherHolds(
  tx: Tx,
  businessId: number,
  locationId: number,
  demand: ReadonlyMap<number, number>,
  saleId?: number,
) {
  if (!demand.size) return;
  const own =
    saleId === undefined
      ? sql`0`
      : sql`coalesce((SELECT sum(r.quantity)
    FROM inventory_reservations r WHERE r.stock_id=inventory_stock.id AND r.business_id=${businessId}
    AND r.sale_id=${saleId} AND r.status='active'),0)`;
  const rows = await tx
    .select({
      variantId: inventoryStock.variantId,
      quantity: inventoryStock.quantity,
      online: sql<number>`greatest(0,coalesce(${inventoryStock.reservedQuantity},0)-${own})`,
      browser: browserHeldStockQuantity,
      card: cardHeldStockQuantity,
      transfer: transferHeldStockQuantity,
    })
    .from(inventoryStock)
    .where(
      and(
        eq(inventoryStock.businessId, businessId),
        eq(inventoryStock.locationId, locationId),
        inArray(inventoryStock.variantId, [...demand.keys()]),
      ),
    );
  const committed = rows.filter((r) => r.browser > 0 || r.online > 0 || r.card > 0 || r.transfer > 0);
  if (!committed.length) return;
  const eligible = await readEligibleStock(
    tx,
    businessId,
    locationId,
    committed.map((r) => r.variantId),
    true,
  );
  for (const row of committed) {
    const sellable = Math.min(Number(row.quantity ?? 0), eligible.get(row.variantId) ?? Infinity);
    const free = sellable - Number(row.online) - Number(row.card) - Number(row.transfer) - Number(row.browser);
    if (demand.get(row.variantId)! <= free + stockTolerance) continue;
    if (row.browser > 0)
      throw new ConflictError("Stock is reserved for offline checkout. Sync the holding register first.", "OFFLINE_STOCK_HELD");
    if (row.online > 0)
      throw new ConflictError(
        "Stock is reserved for another online order. Check available units before retrying.",
        "ONLINE_STOCK_HELD",
      );
    if (row.card > 0)
      throw new ConflictError("Some stock is held for a pending card checkout.", "POS_CARD_STOCK_HELD");
    throw new ConflictError("Some stock is reserved for an approved transfer.", "TRANSFER_STOCK_HELD");
  }
}
