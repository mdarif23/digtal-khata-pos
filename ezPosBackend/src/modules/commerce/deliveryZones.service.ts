import { and, asc, eq, ne } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { storefrontDeliveryZones as zones } from "../../db/schema/storefrontDeliveryZones.js";
import { storefronts } from "../../db/schema/storefronts.js";
import { BadRequestError } from "../../utils/handleError.js";
import type { DbTransaction } from "../purchases/purchase.types.js";

export function calculateDeliveryFee(
  zone: { rate: number; freeThreshold: number | null },
  subtotal: number,
) {
  return zone.freeThreshold !== null && subtotal >= zone.freeThreshold
    ? 0
    : Number(zone.rate);
}

function counterZones(businessId: number, executor: typeof db | DbTransaction, zoneId?: number) {
  return executor.select({
    id: zones.id,
    name: zones.name,
    areas: zones.areas,
    rate: zones.rate,
    freeThreshold: zones.freeThreshold,
    storefrontName: storefronts.name,
  }).from(zones).innerJoin(storefronts, eq(zones.storefrontId, storefronts.id))
    .where(and(
      eq(storefronts.businessId, businessId),
      ne(storefronts.status, "archived"),
      eq(zones.isActive, true),
      zoneId === undefined ? undefined : eq(zones.id, zoneId),
    ));
}

export function listCounterDeliveryZones(businessId: number) {
  return counterZones(businessId, db).orderBy(asc(zones.name), asc(zones.id));
}

export async function findCounterDeliveryFee(
  tx: DbTransaction,
  businessId: number,
  zoneId: number,
  subtotal: number,
) {
  const [zone] = await counterZones(businessId, tx, zoneId).limit(1);
  return zone ? calculateDeliveryFee(zone, subtotal) : null;
}

export async function quoteCounterDeliveryFee(
  ...args: Parameters<typeof findCounterDeliveryFee>
) {
  const fee = await findCounterDeliveryFee(...args);
  if (fee === null) throw new BadRequestError("Choose an active delivery zone.");
  return fee;
}
