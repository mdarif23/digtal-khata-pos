import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { stockTransferLanes } from "../../db/schema/stockTransfers.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";

type Reader = Pick<typeof db, "select">;
const quantity = z.number().min(0).max(2_147_483_647).refine((value) => Math.round(value * 1000) / 1000 === value);
const locationId = z.number().int().positive();
export const transferLaneSchema = z.object({
  sourceId: locationId, destinationId: locationId, enabled: z.boolean(),
  leadDays: z.number().int().min(0).max(90), fixedCost: z.number().min(0).max(999_999_999),
  variableCost: z.number().min(0).max(99_999_999), minimumQuantity: quantity,
  maximumQuantity: quantity.refine((value) => value > 0).nullable(), autoDraft: z.boolean(),
  reservationHours: z.number().int().min(1).max(720).nullable().optional(), autoReserve: z.boolean().optional(),
}).refine((lane) => lane.sourceId !== lane.destinationId &&
  (lane.maximumQuantity === null ? !lane.autoDraft : lane.maximumQuantity >= lane.minimumQuantity) &&
  (!lane.autoReserve || (lane.autoDraft && lane.reservationHours != null)),
"Choose distinct locations and compatible limits. Automatic reservations require scheduled drafts and a reservation duration.");

export function listTransferLanes(businessId: number, locationIds?: number[]) {
  return db.select().from(stockTransferLanes).where(and(eq(stockTransferLanes.businessId, businessId),
    locationIds === undefined ? undefined : inArray(stockTransferLanes.sourceId, locationIds),
    locationIds === undefined ? undefined : inArray(stockTransferLanes.destinationId, locationIds)))
    .orderBy(stockTransferLanes.sourceId, stockTransferLanes.destinationId);
}

export async function saveTransferLane(businessId: number, userId: number, input: z.output<typeof transferLaneSchema>) {
  return db.transaction(async (tx) => {
    const endpoints = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.businessId, businessId),
      inArray(locations.id, [input.sourceId, input.destinationId]), eq(locations.status, "active")));
    if (endpoints.length !== 2) throw new BadRequestError("Choose two active locations in this business.");
    const settings = { ...input, reservationHours: input.reservationHours ?? null, autoReserve: input.autoReserve ?? false };
    const [lane] = await tx.insert(stockTransferLanes).values({ ...settings, businessId }).onConflictDoUpdate({
      target: [stockTransferLanes.businessId, stockTransferLanes.sourceId, stockTransferLanes.destinationId], set: settings,
    }).returning();
    if (!lane) throw new ConflictError("Unable to save transfer route.");
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId: input.sourceId, action: "stock_transfer.lane_saved",
      entityType: "stock_transfer_lane", entityId: lane.id, metadata: { destinationId: input.destinationId,
        enabled: input.enabled, autoDraft: input.autoDraft, autoReserve: settings.autoReserve, reservationHours: settings.reservationHours } });
    return lane;
  });
}

export async function readTransferLane(reader: Reader, businessId: number, sourceId: number, destinationId: number) {
  const [lane] = await reader.select().from(stockTransferLanes).where(and(eq(stockTransferLanes.businessId, businessId),
    eq(stockTransferLanes.sourceId, sourceId), eq(stockTransferLanes.destinationId, destinationId)));
  return lane;
}

export async function requireEnabledTransferLane(reader: Reader, businessId: number, sourceId: number, destinationId: number) {
  const lane = await readTransferLane(reader, businessId, sourceId, destinationId);
  if (lane && !lane.enabled) throw new ConflictError("This transfer route is disabled.");
  return lane;
}
