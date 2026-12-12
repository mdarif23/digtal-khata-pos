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
export async function sweepExpiringInventory(businessId?: number): Promise<number> {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("../db/schema/index.js");
  const { notifyInTx } = await import("../services/notifications.js");
  // Rank within each tenant so one large catalogue cannot monopolize the sweep.
  const { rows } = await db.execute<{
    id: number; tenant: number; location: number; variant: number; name: string;
    expired: boolean; expiry: string; quantity: number; token: string;
  }>(sql`
    WITH candidates AS (
      SELECT b.id, b.business_id AS tenant, b.location_id AS location, v.id AS variant, p.name,
        b.expiry_date < d.today AS expired, b.expiry_date::text AS expiry, b.quantity_remaining AS quantity,
        (CASE WHEN b.expiry_date < d.today THEN 'expired:' ELSE 'expiring:' END) || b.id || ':' || d.today AS token
      FROM inventory_batches b
      JOIN businesses org ON org.id=b.business_id
      CROSS JOIN LATERAL (SELECT (statement_timestamp() AT TIME ZONE org.timezone)::date AS today) d
      JOIN product_variants v ON v.id=b.variant_id
      JOIN products p ON p.id=v.product_id AND p.business_id=b.business_id
      LEFT JOIN pos_settings ps ON ps.business_id=b.business_id
      LEFT JOIN inventory_health_monitor_settings monitor ON monitor.business_id=b.business_id
      WHERE ${businessId === undefined ? sql`true` : sql`b.business_id=${businessId}`}
        AND b.quantity_remaining>0 AND b.expiry_date <= d.today + COALESCE(ps.expiry_warning_days,7)::int
        AND NOT COALESCE((monitor.settings->'enabled') ?
          (CASE WHEN b.expiry_date < d.today THEN 'expired' ELSE 'upcoming_expiry' END),false)
    )
    SELECT c.* FROM candidates c
    WHERE NOT EXISTS (SELECT FROM notifications n WHERE n.business_id=c.tenant AND n.dedupe_key=c.token)
    ORDER BY row_number() OVER (PARTITION BY tenant ORDER BY expired DESC, expiry, id), tenant LIMIT 200
  `);
  let count = 0;
  for (const row of rows) {
    const created = await notifyInTx(db, {
      businessId: row.tenant, kind: row.expired ? "expired_inventory" : "expiring_inventory",
      severity: row.expired ? "critical" : "warning",
      title: row.name + (row.expired ? " has expired stock" : " expires soon"),
      body: row.quantity + (row.expired ? " unit(s) expired on " : " unit(s) expire on ") + row.expiry + ". Review this batch.",
      payload: { locationId: row.location, batchId: row.id, variantId: row.variant },
      dedupeKey: row.token, dedupeWindow: "exact",
    });
    if (created !== null) count++;
  }
  return count;
}
