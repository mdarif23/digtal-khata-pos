import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryReservations } from "../../db/schema/inventoryReservations.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { locations } from "../../db/schema/locations.js";
import { sales } from "../../db/schema/sales.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { totalReservedStockQuantity } from "../sales/posCardStockHolds.js";
import { createReservationsInTx, releaseReservationsForSaleInTx } from "./reservations.service.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { unrestrictedBatchQuantity } from "../inventory/batchAvailability.js";
import { batchSaleEligible, expiryPolicyField } from "../inventory/batchExpiry.js";

const shippingLocations = ["store", "warehouse", "central_warehouse", "regional_warehouse", "fulfillment_center"];
type Scope = { businessId: number; userId: number; accessibleLocationIds: number[] };

async function readPendingOrder(tx: Tx, scope: Scope, orderId: number) {
  const [order] = await tx.select().from(sales).where(and(eq(sales.id, orderId), eq(sales.businessId, scope.businessId),
    inArray(sales.channel, ["custom_storefront", "woocommerce"]))).for("update");
  if (!order) throw new NotFoundError("Online order not found.");
  if (order.locationId === null || !scope.accessibleLocationIds.includes(order.locationId)) throw new ForbiddenError("Source location access is required.");
  if (order.status !== "pending" || order.fulfillmentStatus !== "unfulfilled" || order.paymentStatus !== "unpaid" || order.pickupStorefrontId !== null) {
    throw new ConflictError("Only unpaid, unfulfilled shipment orders can change fulfillment location.");
  }
  const holds = await tx.select().from(inventoryReservations).where(and(eq(inventoryReservations.businessId, scope.businessId),
    eq(inventoryReservations.saleId, orderId), eq(inventoryReservations.status, "active"), gt(inventoryReservations.expiresAt, new Date())))
    .orderBy(asc(inventoryReservations.id)).for("update", { noWait: true });
  const lines = new Map<number, number>();
  for (const hold of holds) {
    if (hold.locationId !== order.locationId) throw new ConflictError("The order’s stock holds no longer match its assigned location.");
    lines.set(hold.variantId, (lines.get(hold.variantId) ?? 0) + hold.quantity);
  }
  const { rows } = await tx.execute<{ variantId: number; quantity: number }>(sql`
    SELECT variant_id AS "variantId", SUM(quantity)::float8 AS quantity FROM sale_items
    WHERE business_id = ${scope.businessId} AND sale_id = ${orderId} GROUP BY variant_id
  `);
  if (!rows.length || rows.length !== lines.size || rows.some((line) => lines.get(line.variantId) !== line.quantity)) {
    throw new ConflictError("The full order must have live stock reservations before changing location.");
  }
  return { order, rows, expiresAt: new Date(Math.min(...holds.map((hold) => hold.expiresAt.getTime()))) };
}

async function candidateLocations(tx: Tx, scope: Scope, lines: { variantId: number; quantity: number }[], originId: number) {
  const choices = await tx.select().from(locations).where(and(eq(locations.businessId, scope.businessId),
    eq(locations.status, "active"), inArray(locations.locationType, shippingLocations), inArray(locations.id, scope.accessibleLocationIds)));
  const rows = await tx.select({ variantId: inventoryStock.variantId, locationId: inventoryStock.locationId,
    available: sql<number>`greatest(0, least(coalesce(${inventoryStock.quantity},0), coalesce((
      SELECT SUM(${unrestrictedBatchQuantity(scope.businessId, sql`b.id`, sql`b.manufacturer_lot_id`, sql`b.quantity_remaining`)})
      FROM inventory_batches b
      WHERE b.business_id = ${scope.businessId} AND b.location_id = ${inventoryStock.locationId}
        AND b.variant_id = ${inventoryStock.variantId} AND b.quantity_remaining > 0
        AND ${batchSaleEligible(scope.businessId, sql`b.variant_id`, sql`b.expiry_date`)}
        AND NOT COALESCE(${expiryPolicyField(scope.businessId, sql`b.variant_id`, "require_exact_batch")}, false)
    ), 0)) - ${totalReservedStockQuantity})`,
  }).from(inventoryStock).where(and(eq(inventoryStock.businessId, scope.businessId),
    inArray(inventoryStock.locationId, choices.map((choice) => choice.id)), inArray(inventoryStock.variantId, lines.map((line) => line.variantId))));
  const available = new Map(rows.map((row) => [`${row.locationId}:${row.variantId}`, row.available]));
  return choices.filter((location) => location.id !== originId && lines.every((line) =>
    (available.get(`${location.id}:${line.variantId}`) ?? 0) >= line.quantity))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name) || a.id - b.id)
    .map(({ id, name, locationType }) => ({ id, name, locationType }));
}

export function getFulfillmentLocationOptions(scope: Scope, orderId: number) {
  return db.transaction(async (tx) => {
    const { order, rows } = await readPendingOrder(tx, scope, orderId);
    return { currentLocationId: order.locationId!, locations: await candidateLocations(tx, scope, rows, order.locationId!) };
  });
}

export function changeFulfillmentLocation(scope: Scope, orderId: number, locationId: number, expectedSourceId: number) {
  return db.transaction(async (tx) => {
    const { businessId, userId } = scope;
    const { order, rows, expiresAt } = await readPendingOrder(tx, scope, orderId);
    if (order.locationId === locationId) return { locationId };
    if (order.locationId !== expectedSourceId) throw new ConflictError("The fulfillment location changed. Refresh the order.");
    if (!scope.accessibleLocationIds.includes(locationId)) throw new ForbiddenError("Destination location access is required.");
    await tx.select({ id: inventoryStock.id }).from(inventoryStock).where(and(eq(inventoryStock.businessId, businessId),
      inArray(inventoryStock.locationId, [expectedSourceId, locationId]), inArray(inventoryStock.variantId, rows.map((row) => row.variantId))))
      .orderBy(asc(inventoryStock.id)).for("update");
    const choices = await candidateLocations(tx, scope, rows, expectedSourceId);
    if (!choices.some((choice) => choice.id === locationId) || expiresAt <= new Date()) {
      throw new ConflictError("The destination cannot reserve the complete order.");
    }
    await releaseReservationsForSaleInTx(tx, businessId, orderId);
    await createReservationsInTx(tx, { businessId, locationId, saleId: orderId, integrationId: order.integrationId, lines: rows, expiresAt });
    await tx.update(sales).set({ locationId, assignedToUserId: null }).where(and(eq(sales.id, orderId), eq(sales.businessId, businessId)));
    const metadata = { fromLocationId: expectedSourceId, locationId };
    await recordOrderEventInTx(tx, { businessId, saleId: orderId, eventType: "fulfillment_location_changed", actorUserId: userId,
      note: "The stock reservation moved to another location.", metadata });
    await recordAuditInTx(tx, { businessId, actorUserId: userId, locationId,
      action: "order.fulfillment_location_changed", entityType: "sale", entityId: orderId, metadata });
    return { locationId };
  });
}
