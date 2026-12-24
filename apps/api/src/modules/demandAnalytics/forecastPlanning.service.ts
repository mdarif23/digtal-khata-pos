import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError } from "../../utils/handleError.js";
import { eligibleDemand, prepareDemandDay, type DemandWindow, type ForecastHorizon } from "./demandAnalytics.calculations.js";
import { readDemandEvidence } from "./demandAnalytics.query.js";
import { loadDemandForecast } from "./demandAnalytics.service.js";
import { applyForecastPlanning, appliesOn, calendarDay } from "./forecastPlanning.calculations.js";
import type { AdjustmentInput } from "./forecastPlanning.schema.js";
import { entityType, readAdjustmentScope, readForecastAdjustments, removeAction, requireForecastAdjustment, saveAction } from "./forecastPlanning.store.js";

type Scope = { businessId: number; locationId: number; variantId: number; window: DemandWindow; horizon: ForecastHorizon };
type Actor = { userId: number; role: string };

export async function loadForecastPlanning(scope: Scope, canViewInterest: boolean) {
  const { businessId, locationId, variantId, window, horizon } = scope;
  return db.transaction(async (tx) => {
    const forecast = await loadDemandForecast(businessId, locationId, variantId, window, horizon, tx);
    if (!forecast) return null;
    const today = forecast.forecastStart;
    const end = calendarDay(today, horizon - 1);
    const rules = await readForecastAdjustments(businessId, locationId, variantId, today, end, tx);
    const events = rules.filter((rule) => rule.kind === "event" && (rule.annual || rule.previousStart) &&
      Array.from({ length: horizon }, (_, offset) => calendarDay(today, offset)).some((day) => appliesOn(rule, day)));
    const evidence = events.length ? await readDemandEvidence(businessId, locationId, [variantId], 550, tx) : [];
    const history = events.flatMap((rule) => {
      if (rule.kind !== "event") return [];
      const active = Array.from({ length: horizon }, (_, offset) => calendarDay(today, offset)).find((day) => appliesOn(rule, day));
      if (!active) return [];
      // Find the complete prior occurrence, including events that span a year boundary.
      let currentStart = active;
      while (appliesOn(rule, calendarDay(currentStart, -1))) currentStart = calendarDay(currentStart, -1);
      let currentEnd = active;
      while (appliesOn(rule, calendarDay(currentEnd, 1))) currentEnd = calendarDay(currentEnd, 1);
      const priorStart = rule.previousStart ?? `${Number(currentStart.slice(0, 4)) - 1}${currentStart.slice(4)}`;
      const priorEnd = rule.previousEnd ?? `${Number(currentEnd.slice(0, 4)) - 1}${currentEnd.slice(4)}`;
      const duration = Math.round((Date.parse(priorEnd) - Date.parse(priorStart)) / 86_400_000) + 1;
      if (priorEnd >= today) return [];
      const summarize = (start: string, finish: string) => {
        const rows = evidence.filter((row) => row.day >= start && row.day <= finish);
        const days = rows.map(prepareDemandDay);
        const eligible = days.map(eligibleDemand).filter((units) => units !== null);
        return { eligibleDays: eligible.length, stockoutDays: days.filter(({ availability }) =>
          availability === "stockout" || availability === "partial_stockout").length,
        dailyUnits: eligible.length >= Math.max(3, Math.ceil(rows.length * 0.8))
          ? eligible.reduce((sum, units) => sum + units, 0) / eligible.length : null };
      };
      const last = evidence.find(({ day }) => day === priorEnd);
      const closingOnHand = last?.replayReconciled && last.firstStockDay && last.firstStockDay <= priorEnd ? last.closingOnHand : null;
      return [{ id: rule.id, start: priorStart, end: priorEnd, closingOnHand, event: summarize(priorStart, priorEnd),
        baseline: summarize(calendarDay(priorStart, -duration), calendarDay(priorStart, -1)) }];
    });
    const interest = canViewInterest ? await tx.execute<{
      requests: number; recordedUnits: number; interested: number; unconfirmed: number; withdrawn: number;
    }>(sql`
      SELECT COUNT(*)::int AS requests, COALESCE(SUM(r.quantity), 0)::float8 AS "recordedUnits",
        COUNT(*) FILTER (WHERE r.interest_status IN ('interested', 'wants_notification'))::int AS interested,
        COUNT(*) FILTER (WHERE r.interest_status = 'none')::int AS unconfirmed,
        COUNT(*) FILTER (WHERE r.interest_status = 'no_longer_interested')::int AS withdrawn
      FROM product_demand_requests r JOIN product_demands d ON d.id = r.demand_id AND d.business_id = r.business_id
      WHERE r.business_id = ${businessId} AND r.location_id = ${locationId} AND d.variant_id = ${variantId}
        AND d.merged_into_id IS NULL AND d.status NOT IN ('rejected', 'dismissed')
        AND r.created_at >= ${forecast.asOf}::timestamptz - (${window}::int * INTERVAL '1 day')
        AND r.created_at < ${forecast.asOf}::timestamptz
    `) : null;
    return { today, rules, history, interest: interest?.rows[0] ?? null,
      statisticalTotal: forecast.forecast.statistical?.horizonUnits ?? null,
      effectiveTotal: forecast.forecast.selected?.horizonUnits ?? null,
      applied: forecast.forecast.planning?.applied ?? [] };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function saveForecastAdjustment(scope: Scope, actor: Actor, adjustment: AdjustmentInput) {
  const { businessId, locationId, variantId, window, horizon } = scope;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inventory.forecast.adjustment'), ${businessId})`);
    const catalog = await readAdjustmentScope(tx, businessId, variantId);
    const forecast = (await loadDemandForecast(businessId, locationId, variantId, window, horizon, tx))!;
    const today = forecast.forecastStart;
    if (adjustment.start > calendarDay(today, 365) || adjustment.end < today && !(adjustment.kind === "event" &&
      adjustment.annual && adjustment.start >= calendarDay(today, -366))) {
      throw new BadRequestError("Choose a current or upcoming date range within one year.");
    }
    if (adjustment.kind === "event" && adjustment.previousEnd && (adjustment.previousEnd >= today ||
      adjustment.previousStart! < calendarDay(today, -460))) {
      throw new BadRequestError("Use prior event dates in the last 460 completed days.");
    }
    const scope = adjustment.kind === "event" ? adjustment.scope : "variant";
    if (scope === "category" && catalog.categoryId === null) throw new BadRequestError("This variant has no category.");
    const scopedVariantId = scope === "variant" ? variantId : null;
    const categoryId = scope === "category" ? catalog.categoryId : null;
    const prior = await readForecastAdjustments(businessId, locationId, variantId, today, calendarDay(today, horizon - 1), tx);
    const original = forecast.forecast.statistical?.dailyProfile ?? null;
    const changed = applyForecastPlanning(original, today, horizon, [...prior,
      { ...adjustment, id: Number.MAX_SAFE_INTEGER, variantId: scopedVariantId, categoryId }]);
    await recordAuditInTx(tx, {
      businessId, locationId, actorUserId: actor.userId, actorRole: actor.role, action: saveAction,
      entityType, entityId: scopedVariantId, metadata: { ...adjustment, scope, categoryId },
      beforeState: { variantId, start: today, horizon, statisticalTotal: forecast.forecast.statistical?.horizonUnits ?? null,
        effectiveTotal: forecast.forecast.selected?.horizonUnits ?? null },
      afterState: { variantId, start: today, horizon, effectiveTotal: changed.total },
    });
  });
}

export async function removeForecastAdjustment(scope: Scope, actor: Actor, adjustmentId: number) {
  const { businessId, locationId, variantId } = scope;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inventory.forecast.adjustment'), ${businessId})`);
    const rules = await readForecastAdjustments(businessId, locationId, variantId, "", "", tx, true);
    requireForecastAdjustment(rules, adjustmentId);
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor.userId, actorRole: actor.role,
      action: removeAction, entityType, entityId: adjustmentId });
  });
}
