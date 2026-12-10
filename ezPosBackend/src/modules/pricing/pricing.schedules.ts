import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbTransaction } from "../../config/db.js";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { locations } from "../../db/schema/locations.js";
import { priceLists, priceListAssignments, priceListRules } from "../../db/schema/priceLists.js";
import { priceSchedules, type ScheduledPriceTarget } from "../../db/schema/priceSchedules.js";
import { productPriceHistory } from "../../db/schema/pricing.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { subscriptions } from "../../db/schema/subscriptions.js";
import { recordAuditInTx } from "../../services/audit.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { notifyInTx } from "../../services/notifications.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import { checkCatalogPrice, loadCatalogValidation, validateCatalogPrice } from "./pricing.apply.service.js";
import { materializePrice } from "./pricing.history.js";
import { resolveVariantCost, resolveVariantCosts } from "./pricing.costProvider.js";
import { publishRealtime } from "../realtime/realtime.service.js";

const id = z.number().int().positive().max(2_147_483_647);
const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
  .refine((value) => z.iso.date().safeParse(value.slice(0, 10)).success && z.iso.time().safeParse(value.slice(11)).success,
    "Enter a valid local date and time.");
export const scheduleInput = z.object({
  variantIds: z.array(id).max(100).default([]),
  productIds: z.array(id).max(100).default([]),
  price: z.number().min(0).max(9_999_999_999.99).multipleOf(0.01),
  locationId: id.nullable().default(null),
  priceListId: id.nullable().default(null),
  channel: z.enum(["pos", "custom_storefront", "woocommerce"]).nullable().default(null),
  startsLocal: localTime, endsLocal: localTime.nullable().default(null),
  reason: z.string().trim().min(1).max(300),
}).refine((input) => input.variantIds.length > 0 || input.productIds.length > 0, "Select products or variants.")
  .refine((input) => input.endsLocal != null || !(input.locationId || input.channel || input.priceListId),
    "A location, channel, or price list schedule requires an end time.");

type Schedule = typeof priceSchedules.$inferSelect;
type Access = { businessId: number; actorUserId: number; locationIds: number[] };

const scopeOf = (schedule: Pick<Schedule, "locationId" | "channel" | "priceListId">) =>
  schedule.locationId != null || schedule.channel != null || schedule.priceListId != null;

async function readVariants(tx: DbTransaction, businessId: number, variantIds: number[], lock = false, productIds: number[] = []) {
  const query = tx.select({
    id: productVariants.id, price: productVariants.sellingPrice, floor: productVariants.minSellingPrice,
  }).from(productVariants)
    .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
    .where(and(eq(productVariants.businessId, businessId), eq(productVariants.status, "active"), eq(products.status, "active"),
      sql`(${variantIds.length ? inArray(productVariants.id, variantIds) : sql`false`}
        OR ${productIds.length ? inArray(products.id, productIds) : sql`false`})`))
    .orderBy(asc(productVariants.id)).limit(101);
  return lock ? query.for("update", { of: productVariants }) : query;
}

async function lockScheduleScope(tx: DbTransaction, businessId: number) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pricing-schedule:${businessId}`}))`);
}

async function checkOverlap(tx: DbTransaction, scope: Pick<Schedule, "id" | "businessId" | "locationId" | "channel" | "startsAt" | "endsAt" | "targets">) {
  const result = await tx.execute(sql`
    SELECT id FROM price_schedules s
    WHERE s.business_id = ${scope.businessId} AND s.id <> ${scope.id}
      AND s.status IN ('approved', 'active')
      AND (${scope.locationId}::int IS NULL OR s.location_id IS NULL OR s.location_id = ${scope.locationId})
      AND (${scope.channel}::text IS NULL OR s.channel IS NULL OR s.channel = ${scope.channel})
      AND tstzrange(s.starts_at, s.ends_at, '[)') &&
        tstzrange(${scope.startsAt.toISOString()}::timestamptz, ${scope.endsAt?.toISOString() ?? null}::timestamptz, '[)')
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.targets) t
        WHERE (t->>'variantId')::int IN (${sql.join(scope.targets.map(({ variantId }) => sql`${variantId}`), sql`, `)}))
    LIMIT 1
  `);
  if (result.rows.length) throw new ConflictError("A schedule already covers these variants, times, and sales scope.");
}

async function parseLocalTime(tx: DbTransaction, local: string, zone: string) {
  const result = await tx.execute<{ utc: string; local: string }>(sql`
    SELECT to_char(instant AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS utc,
      to_char(instant AT TIME ZONE ${zone}, 'YYYY-MM-DD"T"HH24:MI') AS local
    FROM (SELECT ${local}::timestamp AT TIME ZONE ${zone} AS instant) t
  `);
  if (result.rows[0]?.local !== local) throw new BadRequestError("This local time does not exist in the business timezone.");
  return new Date(result.rows[0].utc);
}

async function readScope(tx: DbTransaction, scope: Pick<Schedule, "businessId" | "locationId" | "channel" | "priceListId">, allowed?: number[]) {
  if (scope.locationId != null) {
    if (allowed && !allowed.includes(scope.locationId)) throw new ForbiddenError("You do not have access to the scheduled location.");
    const [loc] = await tx.select({ id: locations.id }).from(locations)
      .where(and(eq(locations.businessId, scope.businessId), eq(locations.id, scope.locationId), eq(locations.status, "active")));
    if (!loc) throw new BadRequestError("The scheduled location is unavailable.");
  }
  if (scope.priceListId == null) return null;
  const [list] = await tx.select().from(priceLists).where(and(eq(priceLists.businessId, scope.businessId),
    eq(priceLists.id, scope.priceListId), eq(priceLists.isActive, true),
    sql`NOT EXISTS (SELECT 1 FROM price_schedules s WHERE s.generated_list_id = ${priceLists.id})`)).for("share");
  if (!list) throw new BadRequestError("Choose an active retail or wholesale price list.");
  const assignments = (await tx.select().from(priceListAssignments).where(and(
    eq(priceListAssignments.listId, list.id), eq(priceListAssignments.businessId, scope.businessId),
  ))).filter((a) => (scope.locationId == null || a.locationId == null || a.locationId === scope.locationId) &&
      (scope.channel == null || a.channel == null || a.channel === scope.channel))
    .map((a) => ({ customerId: a.customerId, groupId: a.groupId,
      locationId: scope.locationId ?? a.locationId, channel: scope.channel ?? a.channel }));
  if (!assignments.length) throw new BadRequestError("No price list assignments match this scope.");
  if (allowed && assignments.some((a) => a.locationId != null && !allowed.includes(a.locationId))) {
    throw new ForbiddenError("You must have access to every matching price list location.");
  }
  return { list, assignments };
}

async function validateTargets(tx: DbTransaction, schedule: Pick<Schedule, "businessId" | "locationId" | "startsAt" | "targets">, lock: boolean) {
  const ids = schedule.targets.map((target) => target.variantId);
  const variants = new Map((await readVariants(tx, schedule.businessId, ids, lock)).map((row) => [row.id, row]));
  const availableCosts = await resolveVariantCosts(tx, schedule.businessId, ids, schedule.locationId);
  const { settings, taxFactor } = await loadCatalogValidation(tx, schedule.businessId, ids, schedule.locationId, schedule.startsAt);
  const costs = new Map<number, number>();
  for (const target of schedule.targets) {
    const variant = variants.get(target.variantId);
    if (!variant || variant.price !== target.oldPrice) {
      throw new ConflictError(`Variant ${target.variantId} changed after this schedule was requested.`);
    }
    const cost = availableCosts.get(target.variantId);
    if (!cost) throw new BadRequestError(`Variant ${target.variantId} has no available cost.`);
    const check = checkCatalogPrice(target.newPrice, variant.floor, cost.cost, settings.minMarginPercent, taxFactor(target.variantId));
    if (check.blockedReason) throw new BadRequestError(`Variant ${target.variantId}. ${check.blockedReason}`);
    costs.set(target.variantId, cost.cost);
  }
  return costs;
}

async function auditSchedule(tx: DbTransaction, schedule: Schedule, actorUserId: number | null, action: string) {
  await recordAuditInTx(tx, {
    businessId: schedule.businessId, actorUserId, locationId: schedule.locationId, action: `pricing.schedule.${action}`,
    entityType: "price_schedule", entityId: schedule.id,
    metadata: { status: schedule.status, priceListId: schedule.priceListId, channel: schedule.channel,
      startsAt: schedule.startsAt, endsAt: schedule.endsAt, requestedBy: schedule.requestedBy, approvedBy: schedule.decidedBy,
      reason: schedule.decisionReason ?? schedule.reason, count: schedule.targets.length, result: schedule.result },
  });
}

export async function createPriceSchedule(access: Access, input: z.output<typeof scheduleInput>) {
  return db.transaction(async (tx) => {
    const businessId = access.businessId;
    const timezone = await getBusinessTimezone(tx, businessId);
    const startsAt = await parseLocalTime(tx, input.startsLocal, timezone);
    const endsAt = input.endsLocal == null ? null : await parseLocalTime(tx, input.endsLocal, timezone);
    if (startsAt <= new Date() || (endsAt && endsAt <= startsAt)) throw new BadRequestError("Choose a future start and a later end.");
    await lockScheduleScope(tx, businessId);
    const scope = { businessId, locationId: input.locationId, channel: input.channel, priceListId: input.priceListId };
    const association = await readScope(tx, scope, access.locationIds);
    const variants = await readVariants(tx, businessId, input.variantIds, false, input.productIds);
    if (!variants.length || variants.length > 100) throw new BadRequestError("Select up to 100 active variants.");
    if (input.variantIds.some((variantId) => !variants.some((row) => row.id === variantId))) {
      throw new BadRequestError("A selected variant is unavailable.");
    }
    if (input.productIds.length) {
      const validProducts = await tx.select({ id: products.id }).from(products)
        .where(and(eq(products.businessId, businessId), eq(products.status, "active"), inArray(products.id, input.productIds)));
      if (new Set(input.productIds).size !== validProducts.length) throw new BadRequestError("A selected product is unavailable.");
    }
    const targets = variants.map((v) => ({ variantId: v.id, oldPrice: v.price, newPrice: input.price }));
    const proposed = { ...scope, startsAt, endsAt, targets };
    await checkOverlap(tx, { ...proposed, id: 0 });
    await validateTargets(tx, proposed, false);
    const [schedule] = await tx.insert(priceSchedules).values({
      ...proposed, timezone, reason: input.reason, listRevision: association?.list.revision ?? null, requestedBy: access.actorUserId,
    }).returning();
    await auditSchedule(tx, schedule!, access.actorUserId, "requested");
    await notifyInTx(tx, {
      businessId, kind: "pricing_approval_requested", title: "Scheduled prices awaiting approval",
      body: `${targets.length} variant(s) in schedule #${schedule!.id}.`,
      payload: { scheduleId: schedule!.id, locationId: schedule!.locationId },
      dedupeKey: `pricing:schedule:${schedule!.id}:requested`, dedupeWindow: "exact",
    }, false);
    return schedule!;
  });
}

export async function listPriceSchedules(access: Access, page: number, limit: number) {
  const where = and(eq(priceSchedules.businessId, access.businessId),
    sql`(${priceSchedules.locationId} IS NULL OR ${access.locationIds.length
      ? inArray(priceSchedules.locationId, access.locationIds) : sql`false`})`);
  const rows = await db.select().from(priceSchedules).where(where).orderBy(desc(priceSchedules.id))
    .limit(limit + 1).offset((page - 1) * limit);
  return { rows: rows.slice(0, limit), hasNext: rows.length > limit, timezone: await getBusinessTimezone(db, access.businessId) };
}

export async function decidePriceSchedule(access: Access, id: number, decision: "approve" | "reject" | "cancel", reason: string | null) {
  return db.transaction(async (tx) => {
    await lockScheduleScope(tx, access.businessId);
    const [schedule] = await tx.select().from(priceSchedules)
      .where(and(eq(priceSchedules.businessId, access.businessId), eq(priceSchedules.id, id))).for("update");
    if (!schedule) throw new NotFoundError("Pricing schedule not found.");
    if (schedule.locationId != null && !access.locationIds.includes(schedule.locationId)) {
      throw new ForbiddenError("You do not have access to the scheduled location.");
    }
    if (decision === "approve" && schedule.requestedBy === access.actorUserId) {
      throw new ForbiddenError("Another authorized user must approve this schedule.");
    }
    if (schedule.status !== "pending" && !(decision === "cancel" && schedule.status === "approved")) {
      throw new ConflictError("This schedule is no longer awaiting a decision.");
    }
    const status = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "cancelled";
    if (decision === "approve") {
      if (schedule.startsAt <= new Date()) throw new ConflictError("The scheduled start has passed.");
      const association = await readScope(tx, schedule, access.locationIds);
      if (association && association.list.revision !== schedule.listRevision) throw new ConflictError("The associated price list changed.");
      await checkOverlap(tx, schedule);
      await validateTargets(tx, schedule, true);
    }
    const [updated] = await tx.update(priceSchedules).set({ status, decisionReason: reason,
      decidedBy: access.actorUserId, decidedAt: new Date(), updatedAt: new Date() }).where(eq(priceSchedules.id, id)).returning();
    await auditSchedule(tx, updated!, access.actorUserId, status);
    return updated!;
  });
}

async function activate(tx: DbTransaction, schedule: Schedule, now: Date) {
  const { id, businessId, targets } = schedule;
  if (schedule.endsAt != null && schedule.endsAt <= now) throw new ConflictError("The scheduled window elapsed before activation.");
  const [business] = await tx.select({ status: businesses.status }).from(businesses).where(eq(businesses.id, businessId));
  if (business?.status !== "active") throw new ConflictError("The business is inactive.");
  const [subscription] = await tx.select({ status: subscriptions.status, currentPeriodEnd: subscriptions.currentPeriodEnd })
    .from(subscriptions).where(eq(subscriptions.businessId, businessId)).orderBy(desc(subscriptions.id)).limit(1);
  if (computeSubscriptionState(subscription ?? null, now).accessMode !== "full") {
    throw new ConflictError("An active subscription is required at the time of activation.");
  }
  const association = await readScope(tx, schedule);
  if (association && association.list.revision !== schedule.listRevision) throw new ConflictError("The associated price list changed.");
  const costs = await validateTargets(tx, schedule, true);
  const scoped = scopeOf(schedule);
  let generatedListId: number | null = null;
  if (scoped) {
    const [list] = await tx.insert(priceLists).values({
      businessId, kind: association?.list.kind ?? "retail", priority: 10_001,
      name: `Scheduled #${id} · ${randomUUID()}`,
    }).returning({ id: priceLists.id });
    generatedListId = list!.id;
    const assignments = association?.assignments ?? [{
      customerId: null, groupId: null, locationId: schedule.locationId, channel: schedule.channel,
    }];
    await tx.insert(priceListAssignments).values(assignments.map((a) => ({ ...a, businessId, listId: list!.id })));
    await tx.insert(priceListRules).values(targets.map((t) => ({
      businessId, listId: list!.id, variantId: t.variantId, method: "fixed" as const, value: t.newPrice,
    })));
  }
  const recorded: ScheduledPriceTarget[] = [];
  for (const target of targets) {
    if (!scoped && target.oldPrice === target.newPrice) {
      recorded.push(target);
      continue;
    }
    const historyId = await scheduledHistory(tx, schedule, target.variantId, target.oldPrice, target.newPrice,
      costs.get(target.variantId) ?? null, "activated", !scoped);
    recorded.push({ ...target, historyId });
  }
  return { generatedListId, targets: recorded, result: { changed: recorded.filter((t) => t.historyId != null).length } };
}

async function scheduledHistory(
  tx: DbTransaction, schedule: Schedule, variantId: number, oldPrice: number, newPrice: number, cost: number | null,
  event: "activated" | "ended", writeCatalog: boolean,
) {
  return materializePrice(tx, {
    businessId: schedule.businessId, actorUserId: null, locationId: schedule.locationId, variantId,
    oldPrice, newPrice, cost, ruleId: null, source: "proposal", writeCatalog,
    reason: schedule.reason, auditAction: `pricing.price.schedule_${event}`,
    auditMetadata: { scheduleId: schedule.id, channel: schedule.channel, priceListId: schedule.priceListId,
      approvedBy: schedule.decidedBy, requestedBy: schedule.requestedBy,
      effectiveAt: event === "activated" ? schedule.startsAt : schedule.endsAt, scoped: !writeCatalog },
  });
}

async function endSchedule(tx: DbTransaction, schedule: Schedule, now: Date) {
  const { businessId, targets, generatedListId } = schedule;
  const variants = await readVariants(tx, businessId, targets.map((target) => target.variantId), true);
  if (generatedListId != null) {
    await tx.update(priceLists).set({ isActive: false, updatedAt: now })
      .where(and(eq(priceLists.businessId, businessId), eq(priceLists.id, generatedListId)));
  }
  let restored = 0;
  let superseded = 0;
  for (const target of targets) {
    if (target.historyId == null) continue;
    const variant = variants.find((v) => v.id === target.variantId);
    if (!variant) {
      superseded++;
      continue;
    }
    const costResult = await resolveVariantCost(tx, businessId, target.variantId, schedule.locationId);
    const cost = costResult.status === "available" ? costResult.cost : null;
    if (generatedListId == null) {
      const [latest] = await tx.select({ id: productPriceHistory.id }).from(productPriceHistory)
        .where(and(eq(productPriceHistory.businessId, businessId), eq(productPriceHistory.variantId, target.variantId)))
        .orderBy(desc(productPriceHistory.id)).limit(1);
      const check = await validateCatalogPrice(tx, businessId, target.variantId, target.oldPrice, variant.floor, cost, null, now);
      if (latest?.id !== target.historyId || variant.price !== target.newPrice || cost == null || check.blockedReason) {
        superseded++;
        continue;
      }
    }
    await scheduledHistory(tx, schedule, target.variantId, target.newPrice,
      generatedListId == null ? target.oldPrice : variant.price, cost, "ended", generatedListId == null);
    restored++;
  }
  return { ...schedule.result, restored, superseded };
}

/** Row locks serialize workers; each price write, history row and transition commits together. */
export async function runPriceScheduleSweep(now = new Date()) {
  const candidates = await db.execute<{ id: number; business_id: number }>(sql`
    SELECT id, business_id FROM price_schedules
    WHERE (status = 'approved' AND starts_at <= ${now.toISOString()}::timestamptz)
      OR (status = 'active' AND ends_at <= ${now.toISOString()}::timestamptz)
    ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, coalesce(ends_at, starts_at), id LIMIT 100
  `);
  for (const candidate of candidates.rows) {
    try {
      const event = await db.transaction(async (tx) => {
        await lockScheduleScope(tx, candidate.business_id);
        const [schedule] = await tx.select().from(priceSchedules).where(eq(priceSchedules.id, candidate.id)).for("update");
        if (!schedule) return;
        const ending = schedule.status === "active" && schedule.endsAt != null && schedule.endsAt <= now;
        if (!ending && (schedule.status !== "approved" || schedule.startsAt > now)) return;
        let status: Schedule["status"] = ending ? "ended" : schedule.endsAt == null ? "applied" : "active";
        let changes: Partial<Pick<Schedule, "generatedListId" | "targets" | "result">>;
        try {
          changes = await tx.transaction(async (savepoint) => ending
            ? { result: await endSchedule(savepoint, schedule, now) }
            : activate(savepoint, schedule, now));
        } catch (error) {
          if (!(error instanceof BadRequestError || error instanceof ConflictError)) throw error;
          changes = { result: { error: error.message } };
          status = "failed";
        }
        const [updated] = await tx.update(priceSchedules).set({ ...changes, status, updatedAt: now })
          .where(eq(priceSchedules.id, schedule.id)).returning();
        const event = status === "failed" ? "failed" : ending ? "ended" : "activated";
        await auditSchedule(tx, updated!, null, event);
        await notifyInTx(tx, {
          businessId: schedule.businessId, kind: `pricing_schedule_${event}`,
          severity: status === "failed" ? "warning" : "info",
          title: event === "activated" ? "Scheduled prices activated" : event === "ended" ? "Scheduled prices ended" : "Scheduled prices failed",
          body: changes.result?.error ?? `Schedule #${schedule.id} · ${schedule.targets.length} variant(s).`,
          payload: { scheduleId: schedule.id, locationId: schedule.locationId },
          dedupeKey: `pricing:schedule:${schedule.id}:${event}`, dedupeWindow: "exact",
        }, false);
        return event;
      });
      if (event) publishRealtime(candidate.business_id, null, { kind: "notification.created" });
      if (event === "activated" || event === "ended") {
        publishRealtime(candidate.business_id, null, { kind: "product.changed", locationId: null });
      }
    } catch (error) {
      console.error("Failed to process a pricing schedule. The job will retry.", { scheduleId: candidate.id, error });
    }
  }
}
