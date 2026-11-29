import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import {
  productDemands,
  productDemandRequests,
  productDemandSettings,
} from "../../db/schema/productDemands.js";
import { customers } from "../../db/schema/customers.js";
import { notifyInTx } from "../../services/notifications.js";
import { queueAndSend } from "../../services/comms.js";
import { recordAuditInTx } from "../../services/audit.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import type { DemandLevel } from "./demand.schemas.js";

/**
 * Owner signals for the Demand Tracker (Phase 2) — built entirely on the
 * existing in-app notification infrastructure (notifyInTx + SSE). No new
 * notification tables, no second system.
 *
 * Dedupe behavior: notifyInTx keys are per-business per-DAY, so a demand
 * that keeps growing re-notifies at most once per level per day — enough
 * signal without spam. Owners mute via product_demand_settings
 * (ownerNotificationsEnabled) or the per-user notification prefs.
 */

type Tx = AuditTx | typeof db;

export async function notifyDemandLevelReached(
  tx: Tx,
  input: {
    businessId: number;
    demandId: number;
    demandName: string;
    level: DemandLevel;
    requestCount: number;
    uniqueCustomers: number;
    enabled: boolean;
  },
): Promise<void> {
  if (!input.enabled) return;
  if (input.level !== "high" && input.level !== "very_high") return;

  const veryHigh = input.level === "very_high";
  await notifyInTx(tx, {
    businessId: input.businessId,
    kind: "product_demand",
    severity: veryHigh ? "critical" : "warning",
    title: veryHigh
      ? `${input.demandName} — very high demand`
      : `${input.demandName} — high demand`,
    body: `${input.requestCount} customer requests (${input.uniqueCustomers} unique customers). Consider stocking it.`,
    payload: {
      demandId: input.demandId,
      level: input.level,
      requestCount: input.requestCount,
    },
    dedupeKey: `demand.level:${input.demandId}:${input.level}`,
  });
}

/**
 * Stale-review sweep (scheduler): demands sitting in new/under_review for
 * longer than the business's staleReviewDays get one notification per day
 * until decided. Businesses without a settings row use the 7-day default;
    * staleReviewDays = 0 disables the sweep for that business.
 */
export async function runDemandStaleSweep(): Promise<{ notified: number }> {
  const candidates = await db
    .select({
      id: productDemands.id,
      businessId: productDemands.businessId,
      name: productDemands.name,
      requestCount: productDemands.requestCount,
      staleDays: sql<number>`COALESCE(${productDemandSettings.staleReviewDays}, 7)`,
      createdAt: productDemands.createdAt,
      lastRequestedAt: productDemands.lastRequestedAt,
    })
    .from(productDemands)
    .leftJoin(
      productDemandSettings,
      eq(productDemandSettings.businessId, productDemands.businessId),
    )
    .where(
      and(
        isNull(productDemands.mergedIntoId),
        sql`${productDemands.status} IN ('new', 'under_review')`,
        sql`COALESCE(${productDemandSettings.ownerNotificationsEnabled}, true) = true`,
        sql`COALESCE(${productDemandSettings.staleReviewDays}, 7) > 0`,
        sql`COALESCE(${productDemands.lastRequestedAt}, ${productDemands.createdAt}) < now() - (COALESCE(${productDemandSettings.staleReviewDays}, 7) || ' days')::interval`,
      ),
    )
    .limit(200);

  let notified = 0;
  for (const demand of candidates) {
    const created = await notifyInTx(db, {
      businessId: demand.businessId,
      kind: "product_demand",
      severity: "warning",
      title: `Demand awaiting review: ${demand.name}`,
      body: `No decision for ${Number(demand.staleDays)} days (${demand.requestCount} requests). Review, approve, or dismiss.`,
      payload: { demandId: demand.id, staleDays: Number(demand.staleDays) },
      dedupeKey: `demand.stale:${demand.id}`,
    });
    if (created) notified += 1;
  }
  return { notified };
}

// ---------------------------------------------------------------------------
// Customer "your product has arrived" notifications (Phase 4)
// ---------------------------------------------------------------------------

export type NotifyChannel = "sms" | "whatsapp" | "email";

export interface NotifyCustomersOutcome {
  requestId: number;
  customerId: number | null;
  recipient: string | null;
  status: "sent" | "failed" | "skipped";
  reason?: string | null;
  /** Set when the request is (or becomes) permanently done. */
  marked: boolean;
}

export interface NotifyCustomersResult {
  outcomes: NotifyCustomersOutcome[];
  sent: number;
  failed: number;
  skipped: number;
}

/**
 * Notify customers who asked to be told when the requested product
 * arrives. Built entirely on the existing comms stack (queueAndSend —
 * consent, per-customer daily cap, provider selection, message log and
 * retry sweep are all inherited). Per-request rules:
 * - candidates: interest interested|wants_notification AND not yet notified
 * - recipients: linked customer's phone/email, else the typed contact on
 *   the request (anonymous walk-ins keep their trail on the request row)
 * - `sent` marks the request notified; `transactional_opt_out` also marks
 *   (a permanent refusal — never re-selected); `daily_cap_reached` and
 *   provider `failed` stay unmarked so a later run can retry them.
 * - graceful degradation: no provider configured → outcome `failed`
 *   (no_provider_configured), nothing marked, nothing crashes.
 */
export async function notifyDemandCustomers(
  businessId: number,
  demandId: number,
  channel: NotifyChannel,
  actorUserId: number,
): Promise<NotifyCustomersResult> {
  const [demand] = await db
    .select({
      id: productDemands.id,
      name: productDemands.name,
      status: productDemands.status,
      mergedIntoId: productDemands.mergedIntoId,
    })
    .from(productDemands)
    .where(
      and(
        eq(productDemands.id, demandId),
        eq(productDemands.businessId, businessId),
      ),
    )
    .limit(1);
  if (!demand) throw new NotFoundError("Demand not found.");
  if (demand.mergedIntoId) {
    throw new BadRequestError("This demand is already merged.");
  }
  if (demand.status !== "available") {
    throw new BadRequestError(
      "Customers can be notified once the product is actually available in stock.",
    );
  }

  const candidates = await db
    .select({
      id: productDemandRequests.id,
      customerId: productDemandRequests.customerId,
      customerNameSnapshot: productDemandRequests.customerName,
      contactPhone: productDemandRequests.contactPhone,
      contactEmail: productDemandRequests.contactEmail,
      customerPhone: customers.phone,
      customerEmail: customers.email,
      customerDisplayName: customers.name,
    })
    .from(productDemandRequests)
    .leftJoin(
      customers,
      and(
        eq(customers.id, productDemandRequests.customerId),
        eq(customers.businessId, businessId),
      ),
    )
    .where(
      and(
        eq(productDemandRequests.businessId, businessId),
        eq(productDemandRequests.demandId, demandId),
        sql`${productDemandRequests.interestStatus} IN ('interested', 'wants_notification')`,
        isNull(productDemandRequests.notificationSentAt),
      ),
    )
    .orderBy(productDemandRequests.id);

  const outcomes: NotifyCustomersOutcome[] = [];
  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const candidate of candidates) {
    const recipient =
      channel === "email"
        ? candidate.customerEmail ?? candidate.contactEmail ?? null
        : candidate.customerPhone ?? candidate.contactPhone ?? null;

    if (!recipient) {
      skipped += 1;
      outcomes.push({
        requestId: candidate.id,
        customerId: candidate.customerId,
        recipient: null,
        status: "skipped",
        reason: "no_contact_for_channel",
        marked: false,
      });
      continue;
    }

    const outcome = await queueAndSend({
      businessId,
      channel,
      customerId: candidate.customerId,
      recipient,
      templateKey: "product_arrived",
      messageClass: "transactional",
      entityType: "product_demand_request",
      entityId: candidate.id,
      variables: {
        productName: demand.name,
        customerName:
          candidate.customerDisplayName ?? candidate.customerNameSnapshot ?? "",
      },
    });

    // Mark the request notified when the message went out — or when the
    // customer permanently refuses (opt-out). Failed/capped stays retryable.
    const shouldMark =
      outcome.status === "sent" ||
      (outcome.status === "skipped" &&
        outcome.reason === "transactional_opted_out");
    if (shouldMark) {
      await db
        .update(productDemandRequests)
        .set({ notificationSentAt: new Date() })
        .where(
          and(
            eq(productDemandRequests.id, candidate.id),
            eq(productDemandRequests.businessId, businessId),
            isNull(productDemandRequests.notificationSentAt),
          ),
        );
    }

    if (outcome.status === "sent") sent += 1;
    else if (outcome.status === "failed") failed += 1;
    else skipped += 1;
    outcomes.push({
      requestId: candidate.id,
      customerId: candidate.customerId,
      recipient,
      status: outcome.status,
      reason: outcome.reason ?? null,
      marked: shouldMark,
    });
  }

  await recordAuditInTx(db, {
    businessId,
    actorUserId,
    action: "demand.customers.notified",
    entityType: "product_demand",
    entityId: demandId,
    metadata: {
      channel,
      candidates: candidates.length,
      sent,
      failed,
      skipped,
    },
  });

  return { outcomes, sent, failed, skipped };
}
