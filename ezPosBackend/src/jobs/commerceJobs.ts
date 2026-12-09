import { and, eq, isNotNull, lt, notExists, sql } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import { inventoryReservations } from "../db/schema/inventoryReservations.js";
import { inventoryStock } from "../db/schema/inventoryStock.js";
import { sales } from "../db/schema/sales.js";
import { salePaymentIntents } from "../db/schema/salePaymentIntents.js";
import { recordOrderEventInTx } from "../modules/commerce/orderTimeline.service.js";
import { publishRealtime } from "../modules/realtime/realtime.service.js";
import { sweepExpiredCardHolds } from "../modules/sales/posCardStockHolds.js";
import { sweepExpiredPickups } from "../modules/commerce/pickup.service.js";

/**
 * Commerce sweeps (Phase 9.1): expire stale online-order reservations.
 *
 * An expired reservation releases its stock hold and cancels the still-
 * pending sale — but ONLY abandoned PREPAID checkouts (a gateway intent
 * exists and was never verified): the customer walked away. A COD order
 * awaiting staff confirmation must never silently vanish on the 30-minute
 * reservation TTL (C3-002) — its hold is released and the order is flagged
 * on the timeline instead; confirming it later simply re-consumes whatever
 * stock is available. Lock ordering matches confirmOnlineOrder (sale row
 * first, then reservations) so the two paths cannot deadlock.
 */
export async function sweepExpiredReservations(
  now: Date = new Date(),
): Promise<number> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({
        id: inventoryReservations.id,
        saleId: inventoryReservations.saleId,
        stockId: inventoryReservations.stockId,
        quantity: inventoryReservations.quantity,
      })
      .from(inventoryReservations)
      .where(
        and(
          eq(inventoryReservations.status, "active"),
          lt(inventoryReservations.expiresAt, now),
          notExists(tx.select({ id: sales.id }).from(sales)
            .where(and(eq(sales.id, inventoryReservations.saleId), isNotNull(sales.pickupStorefrontId)))),
        ),
      )
      .for("update", { skipLocked: true });

    let expired = 0;
    for (const reservation of due) {
      if (reservation.saleId) {
        // Lock the sale first (same order as confirmation) and cancel it
        // only if it is still pending — a confirmed/paid sale owns its
        // reservation as 'confirmed', which this sweep never selects.
        const [sale] = await tx
          .select({ id: sales.id, status: sales.status, businessId: sales.businessId })
          .from(sales)
          .where(eq(sales.id, reservation.saleId))
          .for("update");
        if (sale && sale.status === "pending") {
          // C3-002: COD orders carry no gateway intent — the money comes at
          // delivery, staff confirm on their own clock.
          const [intent] = await tx
            .select({ id: salePaymentIntents.id })
            .from(salePaymentIntents)
            .where(eq(salePaymentIntents.saleId, sale.id))
            .limit(1);
          if (intent) {
            await tx
              .update(sales)
              .set({ status: "cancelled" })
              .where(eq(sales.id, sale.id));
          } else {
            await recordOrderEventInTx(tx, {
              businessId: sale.businessId,
              saleId: sale.id,
              eventType: "reservation_expired",
              actorType: "system",
              note:
                "Stock hold expired after 30 minutes — the order stays open for staff review.",
            });
            publishRealtime(sale.businessId, null, {
              kind: "order.updated",
              saleId: sale.id,
            });
          }
        }
      }
      await tx
        .update(inventoryReservations)
        .set({ status: "expired" })
        .where(eq(inventoryReservations.id, reservation.id));
      await tx
        .update(inventoryStock)
        .set({
          reservedQuantity: sql`greatest(0, ${inventoryStock.reservedQuantity} - ${reservation.quantity})`,
        })
        .where(eq(inventoryStock.id, reservation.stockId));
      expired += 1;
    }
    return expired;
  });
}

export async function runCommerceSweeps(
  now: Date = new Date(),
): Promise<{ reservationsExpired: number; heldSalesExpired: number; expiryNotifications: number }> {
  const results = { reservationsExpired: 0, heldSalesExpired: 0, expiryNotifications: 0 };
  try {
    results.reservationsExpired = await sweepExpiredReservations(now);
  } catch (err) {
    console.error("Reservation expiry sweep failed:", err);
  }
  try {
    await sweepExpiredPickups(now);
  } catch (err) {
    console.error("Pickup expiry sweep failed:", err);
  }
  try {
    await sweepExpiredCardHolds(now);
  } catch (err) {
    console.error("Card stock hold cleanup failed:", err);
  }
  try {
    const { expireHeldSales } = await import(
      "../modules/heldSales/heldSales.service.js"
    );
    results.heldSalesExpired = await expireHeldSales();
  } catch (err) {
    console.error("Held-sale expiry sweep failed:", err);
  }
  try {
    results.expiryNotifications = await sweepExpiringInventory();
  } catch (err) {
    console.error("Expiring-inventory sweep failed:", err);
  }
  return results;
}

/**
 * Expiring-inventory notifications (Module 14; P3 Phase 2 F.5): batches
 * nearing expiry within the business's window (pos_settings.expiry_warning_days,
 * default 7 — previously a fixed window) plus batches ALREADY expired with
 * stock remaining (kind expired_inventory), deduped per batch per day.
 */
async function sweepExpiringInventory(): Promise<number> {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("../db/schema/index.js");
  const { notifyExpiringBatches, notifyExpiredBatches } = await import(
    "../services/notifications.js"
  );
  // Per-business window: LEFT JOIN pos_settings so absent rows keep the
  // 7-day default — one query, per-row window.
  const result = await db.execute(sql`
    SELECT b.id AS "batchId", p.name AS "productName",
           b.expiry_date::text AS "expiryDate",
           b.quantity_remaining AS "quantity",
           b.business_id AS "businessId"
    FROM inventory_batches b
    JOIN product_variants v ON v.id = b.variant_id
    JOIN products p ON p.id = v.product_id
    LEFT JOIN pos_settings ps ON ps.business_id = b.business_id
    LEFT JOIN inventory_health_monitor_settings monitor ON monitor.business_id = b.business_id
    WHERE b.quantity_remaining > 0
      AND b.expiry_date IS NOT NULL
      AND NOT COALESCE((monitor.settings->'enabled') ? 'upcoming_expiry',false)
      AND b.expiry_date >= CURRENT_DATE
      AND b.expiry_date <= (CURRENT_DATE + (COALESCE(ps.expiry_warning_days, 7) || ' days')::interval)
    LIMIT 100
  `);
  const rows = result.rows as {
    batchId: number;
    productName: string;
    expiryDate: string;
    quantity: number;
    businessId: number;
  }[];
  const byBusiness = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = byBusiness.get(row.businessId) ?? [];
    list.push(row);
    byBusiness.set(row.businessId, list);
  }
  for (const [businessId, list] of byBusiness) {
    await notifyExpiringBatches(businessId, list);
  }

  // Already-expired batches with stock left — a distinct, stronger signal.
  const expiredResult = await db.execute(sql`
    SELECT b.id AS "batchId", p.name AS "productName",
           b.expiry_date::text AS "expiryDate",
           b.quantity_remaining AS "quantity",
           b.business_id AS "businessId",
           v.id AS "variantId", b.location_id AS "locationId"
    FROM inventory_batches b
    JOIN product_variants v ON v.id = b.variant_id
    JOIN products p ON p.id = v.product_id
    LEFT JOIN inventory_health_monitor_settings monitor ON monitor.business_id = b.business_id
    WHERE b.quantity_remaining > 0
      AND b.expiry_date IS NOT NULL
      AND NOT COALESCE((monitor.settings->'enabled') ? 'expired',false)
      AND b.expiry_date < CURRENT_DATE
    LIMIT 100
  `);
  const expiredRows = expiredResult.rows as {
    batchId: number;
    productName: string;
    expiryDate: string;
    quantity: number;
    businessId: number;
    variantId: number;
    locationId: number;
  }[];
  const expiredByBusiness = new Map<number, typeof expiredRows>();
  for (const row of expiredRows) {
    const list = expiredByBusiness.get(row.businessId) ?? [];
    list.push(row);
    expiredByBusiness.set(row.businessId, list);
  }
  for (const [businessId, list] of expiredByBusiness) {
    await notifyExpiredBatches(businessId, list);
  }
  return rows.length + expiredRows.length;
}
