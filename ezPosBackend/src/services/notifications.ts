import { costAlertKinds } from "../modules/inventoryHealth/inventoryHealth.monitorRules.js";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import {
  notificationPrefs,
  notificationReads,
  notifications,
} from "../db/schema/notifications.js";
import { steadfastCodRefundFollowUps } from "../db/schema/sslcommerzPayouts.js";
import { BadRequestError } from "../utils/handleError.js";
import { publishRealtime } from "../modules/realtime/realtime.service.js";
import type { DbTransaction } from "../modules/purchases/purchase.types.js";

/**
 * Notification center (Module 14): generated from real backend events with
 * per-day deduplication, delivered over the existing SSE stream. Muted
 * kinds (per user) are filtered at READ time — generation always records
 * the event so history stays complete.
 */

type Tx = DbTransaction | typeof db;

export type InventoryNotificationAccess = {
  locations: number[]; cost: boolean; transfer: boolean; purchase: boolean; reports?: boolean; pricing?: boolean;
  lossPrevention?: { ruleKeys: string[]; locations: number[] | null };
  supplierRisk?: { procurement: boolean; issues: boolean; payments: boolean; credit: boolean };
  cashRisk?: boolean;
  assistantReviews?: { businessWide: boolean };
};

export type NotificationKind =
  | "ai_business_review"
  | "ai_sales_alert"
  | "inventory_health"
  | "loss_prevention_alert"
  | "forecast_stockout"
  | "forecast_replenishment"
  | "forecast_supplier_delay"
  | "forecast_daily_summary"
  | "forecast_weekly_summary"
  | "low_stock"
  | "out_of_stock"
  | "expiring_inventory"
  | "expired_inventory"
  | "warranty_expiring"
  | "warranty_claim"
  | "supplier_warranty_claim"
  | "procurement_savings_opportunity"
  | "supplier_quotation_expiry"
  | "supplier_risk"
  | "supplier_issue_risk"
  | "supplier_payment_risk"
  | "supplier_credit_risk"
  | "register_discrepancy"
  | "stock_transfer_discrepancy"
  | "integration_failure"
  | "price_increase"
  | "price_decrease"
  | "pricing_approval_requested"
  | "pricing_schedule_activated"
  | "pricing_schedule_failed"
  | "pricing_schedule_ended"
  | "budget_alert"
  | "cash_flow_risk"
  | "store_credit_expired"
  | "product_demand"
  | "steadfast_cod_refund_follow_up"
  | "system"
  | "backup"
  | "restore";

export interface NotifyInput {
  businessId: number;
  recipientUserId?: number;
  kind: NotificationKind;
  severity?: "info" | "warning" | "critical";
  title: string;
  body?: string | null;
  payload?: Record<string, unknown> | null;
  /** Repeats with the same key on the same day are suppressed. */
  dedupeKey?: string | null;
  dedupeWindow?: "exact";
}

function dedupeKeyFor(input: NotifyInput): string | null {
  if (!input.dedupeKey) return null;
  if (input.dedupeWindow === "exact") return input.dedupeKey;
  const day = new Date().toISOString().slice(0, 10);
  return `${input.dedupeKey}:${day}`;
}

/**
 * Records a notification (deduplicated) and pushes the SSE signal. Safe
 * inside a transaction — the SSE push happens after the caller's commit
 * flows (the signal is advisory; clients refetch through the API).
 */
export async function notifyInTx(
  tx: Tx,
  input: NotifyInput,
  publish = true,
): Promise<number | null> {
  const dedupeKey = dedupeKeyFor(input);
  const [created] = await tx
    .insert(notifications)
    .values({
      businessId: input.businessId,
      kind: input.kind,
      severity: input.severity ?? "info",
      title: input.title,
      body: input.body ?? null,
      payload: input.payload ?? null,
      dedupeKey,
      recipientUserId: input.recipientUserId ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: notifications.id });
  if (!created) return null; // deduped
  if (publish) publishRealtime(input.businessId, null, { kind: "notification.created" }, input.recipientUserId);
  return created.id;
}

/** Stock alerts after a sale reduces a variant's quantity. */
export async function notifyStockLevel(
  tx: Tx,
  input: {
    businessId: number;
    variantId: number;
    productName: string;
    newQuantity: number;
    alertQuantity: number;
    locationId: number;
  },
): Promise<void> {
  if (input.newQuantity <= 0) {
    await notifyInTx(tx, {
      businessId: input.businessId,
      kind: "out_of_stock",
      severity: "critical",
      title: `${input.productName} is out of stock`,
      body: "Sellouts block sales — restock or transfer stock to this location.",
      payload: { variantId: input.variantId, locationId: input.locationId },
      dedupeKey: `out_of_stock:${input.variantId}:${input.locationId}`,
    });
    return;
  }
  if (input.alertQuantity > 0 && input.newQuantity <= input.alertQuantity) {
    await notifyInTx(tx, {
      businessId: input.businessId,
      kind: "low_stock",
      severity: "warning",
      title: `${input.productName} is running low`,
      body: `${input.newQuantity} left (alert level ${input.alertQuantity}).`,
      payload: { variantId: input.variantId, locationId: input.locationId },
      dedupeKey: `low_stock:${input.variantId}:${input.locationId}`,
    });
  }
}

/** Expiring batches — swept daily by the scheduler. */
export async function notifyExpiringBatches(
  businessId: number,
  batches: { batchId: number; productName: string; expiryDate: string; quantity: number }[],
): Promise<void> {
  for (const batch of batches) {
    await notifyInTx(db, {
      businessId,
      kind: "expiring_inventory",
      severity: "warning",
      title: `${batch.productName} expires soon`,
      body: `${batch.quantity} unit(s) expire on ${batch.expiryDate}.`,
      payload: { batchId: batch.batchId },
      dedupeKey: `expiring:${batch.batchId}`,
    });
  }
}

/** P3 Phase 2 (F.5): batches already expired with stock left — swept daily. */
export async function notifyExpiredBatches(
  businessId: number,
  batches: {
    batchId: number;
    productName: string;
    expiryDate: string;
    quantity: number;
    variantId: number;
    locationId: number;
  }[],
): Promise<void> {
  for (const batch of batches) {
    await notifyInTx(db, {
      businessId,
      kind: "expired_inventory",
      severity: "critical",
      title: `${batch.productName} has expired stock`,
      body: `${batch.quantity} unit(s) expired on ${batch.expiryDate} — expired batches can no longer be sold. Adjust or write them off.`,
      payload: {
        batchId: batch.batchId,
        variantId: batch.variantId,
        locationId: batch.locationId,
      },
      dedupeKey: `expired:${batch.batchId}`,
    });
  }
}

/** Register close with a cash discrepancy. */
export async function notifyRegisterDiscrepancy(
  tx: Tx,
  input: {
    businessId: number;
    sessionId: number;
    registerName: string;
    difference: number;
    countKey?: string;
  },
): Promise<void> {
  await notifyInTx(tx, {
    businessId: input.businessId,
    kind: "register_discrepancy",
    severity: "warning",
    title: `Cash discrepancy on ${input.registerName}`,
    body: `Cash ${input.difference < 0 ? "shortage" : "overage"} of ৳${Math.abs(input.difference).toFixed(2)}.`,
    payload: { sessionId: input.sessionId },
    dedupeKey: input.countKey ? `register:${input.sessionId}:${input.countKey}` : `register:${input.sessionId}`,
  });
}

/** Integration sweep failures (jobs report them; deduped per day). */
export async function notifyIntegrationFailure(
  businessId: number,
  detail: string,
): Promise<void> {
  await notifyInTx(db, {
    businessId,
    kind: "integration_failure",
    severity: "warning",
    title: "Integration sync problem",
    body: detail,
    dedupeKey: `integration:${detail.slice(0, 60)}`,
  });
}

// --- read state + prefs ------------------------------------------------------

function visibleNotifications(businessId: number, userId: number, inventory?: InventoryNotificationAccess) {
  const locationIds = inventory?.locations.map(String) ?? [];
  const locations = sql.join(locationIds.map((location) => sql`${location}`), sql`, `);
  const inventoryCondition = locationIds.length && inventory?.reports !== false ? sql`(
    ${notifications.payload}->>'locationId' IN (${locations})
    AND (${notifications.payload}->>'inventoryKind' NOT IN (${sql.join(costAlertKinds.map((kind) => sql`${kind}`), sql`, `)}) OR ${inventory!.cost})
    AND (${notifications.payload}->>'inventoryKind' <> 'transfer' OR
      (${inventory!.transfer} AND ${notifications.payload}->>'destinationId' IN (${locations})))
    AND (${notifications.payload}->>'inventoryKind' <> 'purchase_overstock' OR ${inventory!.purchase})
  )` : sql`false`;
  const forecastCondition = locationIds.length && inventory?.reports !== false ? sql`(
    ${notifications.payload}->>'locationId' IN (${locations})
    AND (${notifications.kind} = 'forecast_stockout' OR ${inventory!.purchase})
    AND EXISTS (SELECT 1 FROM locations l WHERE l.business_id=${notifications.businessId}
      AND l.id::text=${notifications.payload}->>'locationId' AND l.status='active')
  )` : sql`false`;
  const priceCondition = locationIds.length && inventory?.cost && inventory.purchase ? sql`(
    ${notifications.payload}->>'locationId' IN (${locations})
    OR (${notifications.payload}->>'locationId' IS NULL AND EXISTS (
      SELECT 1 FROM purchases p WHERE p.business_id = ${notifications.businessId}
        AND p.id::text = ${notifications.payload}->>'purchaseId' AND p.location_id::text IN (${locations})
    ))
  )` : sql`false`;
  const access = inventory?.lossPrevention;
  const detectionCondition = access?.ruleKeys.length ? sql`(
    ${notifications.payload}->>'ruleKey' IN (${sql.join(access.ruleKeys.map((key) => sql`${key}`), sql`, `)})
    AND ${access.locations === null ? sql`true` : access.locations.length ? sql`${notifications.payload}->>'locationId' IN (
      ${sql.join(access.locations.map((id) => sql`${String(id)}`), sql`, `)})` : sql`false`}
  )` : sql`false`;
  const supplierScope = locationIds.length ? sql`${notifications.payload}->>'locationId' IN (${locations})` : sql`false`;
  const supplierRisk = inventory?.supplierRisk;
  const reviewScope = inventory?.assistantReviews;
  const assistantScope = reviewScope ? sql`(
    (${notifications.payload}->'scope'->>'kind' = 'business' AND ${reviewScope.businessWide}) OR
    (${notifications.payload}->'scope'->>'kind' = 'locations'
      AND ${JSON.stringify(inventory?.locations ?? [])}::jsonb @> (${notifications.payload}->'scope'->'ids'))
  )` : sql`false`;
  return and(
    sql`(${notifications.kind} NOT IN ('supplier_risk','procurement_savings_opportunity','supplier_quotation_expiry') OR (${supplierRisk?.procurement ?? false} AND ${supplierScope}))`,
    sql`(${notifications.kind} <> 'supplier_issue_risk' OR (${supplierRisk?.issues ?? false} AND ${supplierScope}))`,
    sql`(${notifications.kind} <> 'supplier_payment_risk' OR (${supplierRisk?.payments ?? false} AND ${supplierScope}))`,
    sql`(${notifications.kind} <> 'supplier_credit_risk' OR ${supplierRisk?.credit ?? false})`,
    sql`(${notifications.kind} <> 'loss_prevention_alert' OR ${detectionCondition})`,
    sql`(${notifications.kind} <> 'inventory_health' OR ${inventoryCondition})`,
    sql`(${notifications.kind} NOT IN ('price_increase', 'price_decrease') OR ${priceCondition})`,
    sql`(${notifications.kind} NOT IN ('pricing_approval_requested', 'pricing_schedule_activated',
      'pricing_schedule_failed', 'pricing_schedule_ended') OR (${inventory?.pricing ?? false} AND
      (${notifications.payload}->>'locationId' IS NULL
        OR ${locationIds.length ? sql`${notifications.payload}->>'locationId' IN (${locations})` : sql`false`})))`,
    sql`(${notifications.kind} NOT IN ('forecast_stockout', 'forecast_replenishment', 'forecast_supplier_delay',
      'forecast_daily_summary', 'forecast_weekly_summary') OR ${forecastCondition})`,
    eq(notifications.businessId, businessId),
    or(isNull(notifications.recipientUserId), eq(notifications.recipientUserId, userId)),
    sql`(${notifications.kind} <> 'cash_flow_risk' OR (${inventory?.cashRisk ?? false} AND ${notifications.recipientUserId} = ${userId}))`,
    sql`(${notifications.kind} NOT IN ('ai_business_review','ai_sales_alert') OR
      (${notifications.recipientUserId} = ${userId} AND ${assistantScope}))`,
    sql`(${notifications.kind} <> 'steadfast_cod_refund_follow_up' OR EXISTS (
      SELECT 1 FROM ${steadfastCodRefundFollowUps}
      WHERE ${steadfastCodRefundFollowUps.businessId} = ${notifications.businessId}
        AND ${steadfastCodRefundFollowUps.reminderNotificationId} = ${notifications.id}
        AND ${steadfastCodRefundFollowUps.assigneeUserId} = ${userId}
    ))`,
  );
}

export async function listNotifications(
  businessId: number,
  userId: number,
  limit = 50,
  inventory?: InventoryNotificationAccess,
) {
  const rows = await db
    .select({
      id: notifications.id,
      kind: notifications.kind,
      severity: notifications.severity,
      title: notifications.title,
      body: notifications.body,
      payload: notifications.payload,
      createdAt: notifications.createdAt,
      readAt: notificationReads.readAt,
    })
    .from(notifications)
    .leftJoin(
      notificationReads,
      and(
        eq(notificationReads.notificationId, notifications.id),
        eq(notificationReads.userId, userId),
      ),
    )
    .where(
      and(
        visibleNotifications(businessId, userId, inventory),
        // Muted kinds are filtered for THIS user at read time.
        sql`${notifications.kind} NOT IN (
          SELECT kind FROM notification_prefs WHERE user_id = ${userId} AND muted
        )`,
      ),
    )
    .orderBy(desc(notifications.createdAt))
    .limit(limit);
  return rows;
}

export async function unreadCount(
  businessId: number,
  userId: number,
  inventory?: InventoryNotificationAccess,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(notifications)
    .leftJoin(
      notificationReads,
      and(
        eq(notificationReads.notificationId, notifications.id),
        eq(notificationReads.userId, userId),
      ),
    )
    .where(
      and(
        visibleNotifications(businessId, userId, inventory),
        sql`${notificationReads.notificationId} IS NULL`,
        sql`${notifications.kind} NOT IN (
          SELECT kind FROM notification_prefs WHERE user_id = ${userId} AND muted
        )`,
      ),
    );
  return Number(row?.count ?? 0);
}

export async function markRead(
  businessId: number,
  userId: number,
  notificationIds: number[],
): Promise<void> {
  if (notificationIds.length === 0) return;
  await db
    .insert(notificationReads)
    .values(
      notificationIds.map((notificationId) => ({
        notificationId,
        userId,
      })),
    )
    .onConflictDoNothing();
  void businessId;
}

export async function markAllRead(
  businessId: number,
  userId: number,
  inventory?: InventoryNotificationAccess,
): Promise<void> {
  const unread = await db
    .select({ id: notifications.id })
    .from(notifications)
    .leftJoin(
      notificationReads,
      and(
        eq(notificationReads.notificationId, notifications.id),
        eq(notificationReads.userId, userId),
      ),
    )
    .where(
      and(
        visibleNotifications(businessId, userId, inventory),
        sql`${notificationReads.notificationId} IS NULL`,
      ),
    );
  await markRead(
    businessId,
    userId,
    unread.map((row) => row.id),
  );
}

export async function getPrefs(businessId: number, userId: number) {
  const kinds: NotificationKind[] = [
    "low_stock",
    "loss_prevention_alert",
    "out_of_stock",
    "inventory_health",
    "expiring_inventory",
    "register_discrepancy",
    "stock_transfer_discrepancy",
    "integration_failure",
    "price_increase",
    "price_decrease",
    "pricing_approval_requested",
    "pricing_schedule_activated",
    "pricing_schedule_ended",
    "pricing_schedule_failed",
    "supplier_risk",
    "procurement_savings_opportunity",
    "supplier_quotation_expiry",
    "supplier_issue_risk",
    "supplier_payment_risk",
    "supplier_credit_risk",
    "cash_flow_risk",
    "ai_business_review",
    "ai_sales_alert",
  ];
  const rows = await db
    .select()
    .from(notificationPrefs)
    .where(eq(notificationPrefs.userId, userId));
  void businessId;
  return kinds.map((kind) => ({
    kind,
    muted: rows.some((row) => row.kind === kind && row.muted),
  }));
}

export async function setPref(
  userId: number,
  kind: string,
  muted: boolean,
): Promise<void> {
  await db
    .insert(notificationPrefs)
    .values({ userId, kind, muted })
    .onConflictDoUpdate({
      target: [notificationPrefs.userId, notificationPrefs.kind],
      set: { muted },
    });
}

/** Guard for the read endpoints: all requested notifications must be visible to the caller. */
export async function assertNotificationsVisible(
  businessId: number,
  userId: number,
  notificationIds: number[],
  inventory?: InventoryNotificationAccess,
): Promise<void> {
  if (notificationIds.length === 0) return;
  const rows = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        visibleNotifications(businessId, userId, inventory),
        inArray(notifications.id, notificationIds),
      ),
    );
  if (rows.length !== notificationIds.length) {
    // Foreign ids are rejected wholesale — never partially marked.
    throw new BadRequestError("Some notifications were not found.");
  }
}


