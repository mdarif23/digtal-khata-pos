import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { stockTransferLanes, stockTransfers } from "../../db/schema/stockTransfers.js";
import { getEntitlements, planHasFeature } from "../../services/entitlements.js";
import { businessLocalDate } from "../../utils/money.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import { stockBalance } from "../inventoryHealth/inventoryHealth.operations.js";
import { authorizeTransfer, createTransfer } from "./stockTransfers.service.js";

function draftRequestId(businessId: number, laneId: number, day: string) {
  const hash = createHash("sha256").update(`transfer-draft:${businessId}:${laneId}:${day}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function runTransferDraftSweeps(now = new Date()) {
  const { rows } = await db.execute<{ id: number; businessId: number; sourceId: number; destinationId: number;
    minimum: number; maximum: number; ownerId: number; timezone: string; autoReserve: boolean }>(sql`
    SELECT l.id, l.business_id AS "businessId", l.source_id AS "sourceId", l.destination_id AS "destinationId",
      l.minimum_quantity::float8 AS minimum, l.maximum_quantity::float8 AS maximum, owner.user_id AS "ownerId", b.timezone,
      l.auto_reserve AS "autoReserve"
    FROM stock_transfer_lanes l JOIN businesses b ON b.id = l.business_id AND b.status = 'active'
    JOIN LATERAL (SELECT m.user_id FROM business_memberships m JOIN roles r ON r.id = m.role_id
      WHERE m.business_id = l.business_id AND m.status = 'active' AND r.slug = 'owner' ORDER BY m.id LIMIT 1) owner ON TRUE
    WHERE l.enabled AND l.auto_draft AND l.maximum_quantity IS NOT NULL
      AND (l.last_auto_draft_day IS NULL OR l.last_auto_draft_day < (${now.toISOString()}::timestamptz AT TIME ZONE b.timezone)::date)
    ORDER BY l.last_auto_draft_day NULLS FIRST, l.id LIMIT 25
  `);
  for (const lane of rows) {
    try {
      const entitlement = await getEntitlements(lane.businessId);
      const day = businessLocalDate(now, lane.timezone);
      if (planHasFeature(entitlement, "multiLocation") && computeSubscriptionState(entitlement.subscription, now).accessMode === "full") {
        const [existing] = await db.select({ id: stockTransfers.id }).from(stockTransfers).where(and(
          eq(stockTransfers.businessId, lane.businessId), eq(stockTransfers.fromLocationId, lane.sourceId),
          eq(stockTransfers.toLocationId, lane.destinationId), eq(stockTransfers.status, "draft"),
        )).limit(1);
        if (!existing) {
          const plan = await stockBalance(lane.businessId, [lane.sourceId, lane.destinationId], lane.destinationId);
          let remaining = lane.maximum;
          const items = [];
          const sourceFloors = new Map<number, number>();
          for (const proposal of plan.proposals) {
            if (remaining < 1 || items.length >= 100) break;
            if (proposal.fromId !== lane.sourceId || proposal.toId !== lane.destinationId) continue;
            const quantity = Math.min(Math.floor(remaining), proposal.quantity);
            remaining -= quantity;
            items.push({ variantId: proposal.variantId, quantity });
            sourceFloors.set(proposal.variantId, proposal.sourceSafetyUnits);
          }
          if (items.length && lane.maximum - remaining >= lane.minimum) {
            const transfer = await createTransfer(lane.businessId, lane.ownerId, true, {
              fromLocationId: lane.sourceId, toLocationId: lane.destinationId, requestId: draftRequestId(lane.businessId, lane.id, day),
              notes: "Suggested by scheduled stock balancing. Review before dispatch.", items,
            }, null, lane.id);
            if (lane.autoReserve) await authorizeTransfer(lane.businessId, lane.ownerId, true, transfer.id, {},
              { laneId: lane.id, sourceFloors });
          }
        }
      }
      await db.update(stockTransferLanes).set({ lastAutoDraftDay: day }).where(eq(stockTransferLanes.id, lane.id));
    } catch (error) {
      console.error("Transfer draft sweep failed.", { businessId: lane.businessId, laneId: lane.id, error });
    }
  }
}
