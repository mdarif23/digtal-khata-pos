import { and, eq, sql } from "drizzle-orm";
import { inventoryBatches } from "../../../db/schema/inventoryBatches.js";
import { inventoryManufacturerLots as lots } from "../../../db/schema/inventoryManufacturerLots.js";
import { ConflictError } from "../../../utils/handleError.js";
import type { DbTransaction } from "../purchase.types.js";
import type { Items, PurchaseItem } from "./receive.types.js";
import { lotIsRecalled } from "../../inventory/batchAvailability.js";

type ReceiptBatch = Items["batches"][number];

/** Acquire lot identities in a stable order before creating any receipt layers. */
export async function claimReceivingLots(
  tx: DbTransaction,
  businessId: number,
  items: Pick<PurchaseItem, "id" | "variantId">[],
  receiveByItem: ReadonlyMap<number, Items>,
) {
  const groups = new Map<string, { variantId: number; manufacturer: string; lotNumber: string; batches: ReceiptBatch[] }>();
  for (const item of items) {
    const receipt = receiveByItem.get(item.id);
    if (!receipt || receipt.receiveNow <= 0 || receipt.trackingType !== "batch") continue;
    for (const batch of receipt.batches) {
      if (!batch.manufacturerLot) continue;
      const { manufacturer, lotNumber } = batch.manufacturerLot;
      const key = JSON.stringify([item.variantId, manufacturer, lotNumber]);
      const group = groups.get(key);
      if (group) group.batches.push(batch);
      else groups.set(key, { variantId: item.variantId, manufacturer, lotNumber, batches: [batch] });
    }
  }

  const ids = new Map<ReceiptBatch, number>();
  for (const key of [...groups.keys()].sort()) {
    const { batches, ...identity } = groups.get(key)!;
    const scope = and(
      eq(lots.businessId, businessId), eq(lots.variantId, identity.variantId),
      eq(lots.manufacturer, identity.manufacturer), eq(lots.lotNumber, identity.lotNumber),
    );
    await tx.insert(lots).values({ businessId, ...identity }).onConflictDoNothing({
      target: [lots.businessId, lots.variantId, lots.manufacturer, lots.lotNumber],
    });
    const [lot] = await tx.select({ id: lots.id }).from(lots).where(scope).for("no key update");
    if (!lot) throw new ConflictError("The manufacturer lot could not be confirmed.");
    const [restriction] = (await tx.execute<{ recalled: boolean }>(sql`
      SELECT ${lotIsRecalled(businessId, lot.id)} AS recalled
    `)).rows;
    if (restriction?.recalled) throw new ConflictError(`Manufacturer lot ${identity.lotNumber} is recalled. Record the units as rejected.`);

    const manufactured = new Set(batches.flatMap((batch) => batch.manufacturedDate?.toISOString().slice(0, 10) ?? []));
    const expires = new Set(batches.flatMap((batch) => batch.expiryDate?.toISOString().slice(0, 10) ?? []));
    const message = `The dates conflict with manufacturer lot ${identity.lotNumber}. Check the printed lot and dates.`;
    if (manufactured.size > 1 || expires.size > 1) throw new ConflictError(message);
    const [manufacturedOn] = manufactured;
    const [expiresOn] = expires;
    const [conflict] = await tx.select({ id: inventoryBatches.id }).from(inventoryBatches)
      .where(and(
        eq(inventoryBatches.businessId, businessId), eq(inventoryBatches.manufacturerLotId, lot.id),
        sql`(coalesce(${inventoryBatches.manufacturedDate} <> ${manufacturedOn ?? null}::date, false)
          OR coalesce(${inventoryBatches.expiryDate} <> ${expiresOn ?? null}::date, false))`,
      )).limit(1);
    if (conflict) throw new ConflictError(message);
    for (const batch of batches) ids.set(batch, lot.id);
  }
  return ids;
}
