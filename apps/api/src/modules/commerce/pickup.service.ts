import { recordDueCollectionInTx } from "../cashRegisters/cashRegisters.service.js";
import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryReservations } from "../../db/schema/inventoryReservations.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import type { Tx } from "../../services/audit.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { cancelOnlineOrderInTx, confirmOnlineOrderInTx } from "./orders.service.js";

const READY_HOLD_HOURS = 48;

async function lockPickup(tx: Tx, businessId: number, saleId: number, locationId: number) {
  const [order] = await tx.select({
    status: sales.status, fulfillmentStatus: sales.fulfillmentStatus, pickupExpiresAt: sales.pickupExpiresAt,
    readyHours:sales.pickupReadyHours, pickupCode: sales.pickupCode, finalTotal: sales.finalTotal, customerId: sales.customerId,
  }).from(sales).where(and(eq(sales.id, saleId), eq(sales.businessId, businessId), eq(sales.locationId, locationId),
    isNotNull(sales.pickupStorefrontId))).for("update");
  if (!order) throw new NotFoundError("Pickup order not found at this location.");
  return order;
}

async function requireActiveHolds(tx: Tx, businessId: number, saleId: number, locationId: number, expiresAt: Date | null) {
  const now = new Date();
  if (!expiresAt || expiresAt <= now) throw new ConflictError("This pickup's stock hold has expired.");
  const scope = and(eq(inventoryReservations.businessId, businessId), eq(inventoryReservations.saleId, saleId),
    eq(inventoryReservations.locationId, locationId), eq(inventoryReservations.status, "active"), gt(inventoryReservations.expiresAt, now));
  const holds = await tx.select().from(inventoryReservations).where(scope).orderBy(asc(inventoryReservations.stockId)).for("update");
  const items = await tx.select({ variantId: saleItems.variantId, quantity: sql<number>`sum(${saleItems.quantity})`.mapWith(Number) })
    .from(saleItems).where(and(eq(saleItems.businessId, businessId), eq(saleItems.saleId, saleId))).groupBy(saleItems.variantId);
  const reserved = new Map(holds.map((hold) => [hold.variantId, hold.quantity]));
  if (!items.length || holds.length !== items.length || items.some((item) => reserved.get(item.variantId) !== item.quantity)) {
    throw new ConflictError("A complete stock hold is required for this pickup.");
  }
  return holds;
}

export async function markPickupReady(businessId: number, saleId: number, locationId: number, actorUserId: number) {
  const changed = await db.transaction(async (tx) => {
    const order = await lockPickup(tx, businessId, saleId, locationId);
    if (order.status !== "pending") throw new ConflictError("Only pending pickup orders can be marked ready.");
    const holds = await requireActiveHolds(tx, businessId, saleId, locationId, order.pickupExpiresAt);
    if (order.fulfillmentStatus === "ready_for_pickup") return false;
    if (order.fulfillmentStatus !== "unfulfilled") throw new ConflictError("This order cannot be marked ready for pickup.");
    const stock = await tx.select({ id: inventoryStock.id, quantity: inventoryStock.quantity }).from(inventoryStock)
      .where(and(eq(inventoryStock.businessId, businessId), inArray(inventoryStock.id, holds.map((hold) => hold.stockId))))
      .orderBy(asc(inventoryStock.id)).for("update");
    const quantityByStock = new Map(stock.map((row) => [row.id, row.quantity]));
    const now = Date.now();
    if (holds.some((hold) => hold.expiresAt.getTime() <= now || (quantityByStock.get(hold.stockId) ?? 0) < hold.quantity)) {
      throw new ConflictError("Reserved stock is no longer available for this pickup.");
    }
    const expiresAt = new Date(now + (order.readyHours ?? READY_HOLD_HOURS) * 60 * 60 * 1000);
    await tx.update(inventoryReservations).set({ expiresAt }).where(inArray(inventoryReservations.id, holds.map((hold) => hold.id)));
    await tx.update(sales).set({ pickupCode: randomBytes(6).toString("hex").toUpperCase(),
      pickupExpiresAt: expiresAt, fulfillmentStatus: "ready_for_pickup" }).where(eq(sales.id, saleId));
    await recordOrderEventInTx(tx, { businessId, saleId, eventType: "ready_for_pickup", previousStatus: "unfulfilled",
      newStatus: "ready_for_pickup", actorUserId, metadata: { locationId, expiresAt } });
    return true;
  });
  if (changed) publishRealtime(businessId, null, { kind: "order.updated", saleId });
}

export async function confirmPickup(businessId: number, saleId: number, locationId: number, actorUserId: number, code: string, serials?:Record<string,string[]>) {
  const changed = await db.transaction(async (tx) => {
    const order = await lockPickup(tx, businessId, saleId, locationId);
    if (order.status === "completed" && order.fulfillmentStatus === "picked_up") return false;
    if (order.status !== "pending" || order.fulfillmentStatus !== "ready_for_pickup") {
      throw new ConflictError("Mark the order ready before confirming pickup.");
    }
    if (order.pickupCode !== code) throw new ConflictError("The pickup code does not match this order.");
    await requireActiveHolds(tx, businessId, saleId, locationId, order.pickupExpiresAt);
    const amount = Number(order.finalTotal ?? 0);
    if (amount > 0) {
      const [payment] = await tx.insert(salePayments).values({ businessId, saleId, customerId: order.customerId, amount,
        paymentMethod: "cash", notes: "Cash collected at pickup" }).returning({ id: salePayments.id });
      await recordDueCollectionInTx(tx, businessId, actorUserId, locationId, amount, payment!.id, null, saleId);
      await recordOrderEventInTx(tx, { businessId, saleId, eventType: "payment_recorded",
        actorUserId, metadata: { method: "cash", amount, locationId } });
    }
    await confirmOnlineOrderInTx(tx, businessId, saleId, { paymentMode: "prepaid", pickupActorUserId: actorUserId,serials });
    return true;
  });
  if (changed) publishRealtime(businessId, null, { kind: "order.updated", saleId });
}

export async function sweepExpiredPickups(now: Date) {
  // Lock the order before touching its holds, like ready, pickup and cancel.
  const expired = await db.transaction(async (tx) => {
    const orders = await tx.select({ id: sales.id, businessId: sales.businessId }).from(sales)
      .where(and(eq(sales.status, "pending"), isNotNull(sales.pickupStorefrontId), lte(sales.pickupExpiresAt, now)))
      .orderBy(asc(sales.pickupExpiresAt), asc(sales.id)).limit(100).for("update", { skipLocked: true });
    for (const order of orders) await cancelOnlineOrderInTx(tx, order.businessId, order.id, "Pickup hold expired.", { actorType: "system" });
    return orders;
  });
  for (const order of expired) publishRealtime(order.businessId, null, { kind: "order.updated", saleId: order.id });
  return expired.length;
}
