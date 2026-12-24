import { and, eq, sql } from "drizzle-orm";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import type { DbTransaction } from "../purchases/purchase.types.js";

// Only for ordinary lines. Composite components are allocated separately.
export async function decrementSaleStockInTx(
  tx: DbTransaction,
  businessId: number,
  locationId: number,
  item: { variantId: number; quantity: number },
  allowNegativeStock: boolean,
) {
  // Online sales: the row was locked+validated, so a plain decrement
  // is safe. Offline-originated sales may reference a variant with NO
  // stock row at this location — the atomic upsert creates it at the
  // negative delta.
  const updatedRows = allowNegativeStock
    ? await tx
        .insert(inventoryStock)
        .values({
          businessId,
          variantId: item.variantId,
          locationId,
          quantity: -item.quantity,
        })
        .onConflictDoUpdate({
          target: [
            inventoryStock.businessId,
            inventoryStock.variantId,
            inventoryStock.locationId,
          ],
          set: {
            quantity: sql`${inventoryStock.quantity} - ${item.quantity}`,
          },
        })
        .returning({
          variantId: inventoryStock.variantId,
          quantity: inventoryStock.quantity,
        })
    : await tx
        .update(inventoryStock)
        .set({
          quantity: sql`${inventoryStock.quantity} - ${item.quantity}`,
        })
        .where(
          and(
            eq(inventoryStock.variantId, item.variantId),
            eq(inventoryStock.businessId, businessId),
            eq(inventoryStock.locationId, locationId),
          ),
        )
        .returning({
          variantId: inventoryStock.variantId,
          quantity: inventoryStock.quantity,
        });

  if (updatedRows.length !== 1) {
    throw new Error(
      `Failed to update stock for variant ${item.variantId}.`,
    );
  }
  return updatedRows;
}
