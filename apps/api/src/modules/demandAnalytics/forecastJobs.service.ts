import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import type { DbLike } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { inboundStockCte } from "../inventory/inventoryPlanningFacts.js";
import { buildReplenishmentProjection, type ProjectionOptions } from "../replenishment/replenishment.service.js";
import { readLeadTimeSuppliers, readProjectionInventoryBatch } from "../replenishment/replenishment.query.js";
import { alertBucket } from "../inventoryHealth/inventoryHealth.monitorRules.js";
import { buildStatisticalForecasts, rememberScheduledForecasts, resolveForecastBatch } from "./demandAnalytics.service.js";
import { forecastSlot, scheduledAttempt, stockoutFingerprint, supplierDelayFingerprint } from "./forecastJobs.rules.js";
import { forecastJobLock, listForecastAlerts, persistForecastAlerts, readJobHistory, readJobLocations,
  readLatestRuns, writeJobRun, type ForecastAlert, type JobCounts, type JobLocation } from "./forecastJobs.store.js";
import { calendarDay } from "./forecastPlanning.calculations.js";

const options = { window: 30, horizon: 30, reviewDays: 14, safetyStock: { method: "unconfigured" },
  minimumOrderQuantity: 0, maximumOrderQuantity: null } satisfies ProjectionOptions;
const batchSize = 40;
const retainedForecasts = 500;
const manualCooldownMs = 5 * 60_000;
let sweeping = false;
let runningJobs = 0;

async function delayedPurchases(tx: DbLike, scope: JobLocation, today: string) {
  const { businessId, locationId } = scope;
  const { rows } = await tx.execute<{ id: number; number: string; supplier: string; expected: string; daysLate: number }>(sql`
    WITH scoped_locations AS (SELECT id FROM locations WHERE id=${locationId} AND business_id=${businessId}),
      ${inboundStockCte(businessId)}
    SELECT DISTINCT p.id, p.purchase_order_number AS number, s.name AS supplier, i.expected_date::text AS expected,
      (${today}::date - i.expected_date)::int AS "daysLate"
    FROM inbound i JOIN purchases p ON p.business_id=${businessId} AND p.id=i.source_id
    JOIN suppliers s ON s.business_id=p.business_id AND s.id=p.supplier_id
    WHERE i.kind='purchase' AND isfinite(i.expected_date) AND i.expected_date < ${today}::date AND i.supplier_response_status IS DISTINCT FROM 'rejected'
      AND (i.confirmed OR EXISTS (SELECT 1 FROM purchase_communications c
        WHERE c.business_id=p.business_id AND c.purchase_id=p.id AND c.purchase_revision=p.purchase_revision
          AND c.supplier_id=p.supplier_id AND ((c.channel='email' AND c.status='sent') OR (c.channel='whatsapp' AND c.status='confirmed'))))
    ORDER BY p.id
  `);
  return rows.map((row): ForecastAlert => ({
    kind: "forecast_supplier_delay", subject: String(row.id), purchaseNumber: row.number,
    title: `${row.number} · ${row.supplier}`, detail: `Expected ${row.expected}. Units remain outstanding.`,
    severity: row.daysLate >= 7 ? "critical" : "warning", fingerprint: supplierDelayFingerprint(row.daysLate, row.expected),
  }));
}

async function collectForecasts(tx: DbLike, scope: JobLocation, day: string) {
  const { businessId, locationId } = scope;
  const forecasts: Awaited<ReturnType<typeof buildStatisticalForecasts>> = [];
  const counts: JobCounts = { scanned: 0, forecasted: 0, stockouts: 0, replenishment: 0, supplierDelays: 0 };
  const alerts: ForecastAlert[] = [];
  const indeterminate: string[] = [];
  let afterId = 0;
  while (true) {
    const { rows } = await tx.execute<{ id: number; name: string; sku: string }>(sql`
      SELECT v.id, p.name, v.sku FROM inventory_stock st
      JOIN product_variants v ON v.business_id=st.business_id AND v.id=st.variant_id
      JOIN products p ON p.business_id=v.business_id AND p.id=v.product_id
      WHERE st.business_id=${businessId} AND st.location_id=${locationId} AND v.id>${afterId}
        AND COALESCE(v.status,'active')='active' AND COALESCE(p.status,'active')='active'
      ORDER BY v.id LIMIT ${batchSize}
    `);
    if (!rows.length) break;
    afterId = rows.at(-1)!.id;
    const fleet = await buildStatisticalForecasts(businessId, locationId, rows.map(({ id }) => id), options.window, options.horizon, tx);
    const byId = new Map(rows.map((row) => [row.id, row]));
    counts.scanned += rows.length;
    forecasts.push(...fleet.slice(0, Math.max(0, retainedForecasts - forecasts.length)));
    if (!fleet.length) continue;
    const first = fleet[0]!;
    if (first.forecastStart !== day) throw new Error("The business date changed during forecast refresh.");
    const demandBatch = await resolveForecastBatch(businessId, locationId, fleet, options.horizon, tx);
    const activeDemand = demandBatch.filter(({ forecast }) => (forecast.selected?.dailyUnits ?? 0) > 0 || forecast.nonzeroDays > 0);
    const stockByVariant = activeDemand.length ? await readProjectionInventoryBatch(tx, businessId, locationId,
      activeDemand.map(({ variantId }) => variantId), first.asOf, day) : null;
    const suppliers = await readLeadTimeSuppliers(tx, businessId, locationId,
      activeDemand.filter(({ forecast }) => (forecast.selected?.dailyUnits ?? 0) > 0).map(({ variantId }) => variantId), first.asOf);
    for (const demand of demandBatch) {
      const { variantId } = demand;
      if (demand.forecast.selected) counts.forecasted++;
      const rate = demand.forecast.selected?.dailyUnits ?? null;
      const positiveEvidence = (rate ?? 0) > 0 || demand.forecast.nonzeroDays > 0;
      if (!positiveEvidence && rate !== null) continue;
      if (!positiveEvidence) {
        indeterminate.push(String(variantId));
        continue;
      }
      const stock = stockByVariant?.get(variantId);
      if (!stock) continue;
      const { projection } = await buildReplenishmentProjection(tx, { businessId, locationId, variantId, demand, stock }, options,
        stock.soldByWeight ? 0.001 : 1, suppliers.get(variantId));
      if (!projection.availability.reconciled) {
        indeterminate.push(String(variantId));
        continue;
      }
      const item = byId.get(variantId)!;
      const common = { variantId, subject: String(variantId), title: `${item.name} · ${item.sku}` };
      if (projection.stockout && projection.stockout.daysRemaining <= scope.settings.stockoutDays) {
        const { timing, daysRemaining, date } = projection.stockout;
        alerts.push({ ...common, kind: "forecast_stockout", fingerprint: stockoutFingerprint(daysRemaining),
          severity: daysRemaining <= 1 ? "critical" : "warning",
          detail: timing === "current" ? "No sellable stock is available." : `Projected to run out by ${date}.` });
        counts.stockouts++;
      }
      const { recommendation } = projection;
      if (recommendation.status === "order_now" && recommendation.quantity && recommendation.orderBy) {
        alerts.push({ ...common, kind: "forecast_replenishment", fingerprint: alertBucket(recommendation.quantity),
          severity: "warning", detail: `Review a replenishment of ${recommendation.quantity} base units by ${recommendation.orderBy}.` });
        counts.replenishment++;
      }
    }
  }
  const delayed = await delayedPurchases(tx, scope, day);
  counts.supplierDelays = delayed.length;
  return { counts, forecasts, alerts: [...alerts, ...delayed], indeterminate };
}

async function sendSummaries(tx: DbLike, scope: JobLocation, slot: ReturnType<typeof forecastSlot>, counts: JobCounts) {
  let sent = 0;
  const { businessId, locationId, settings } = scope;
  const payload = { locationId };
  if (settings.dailySummary && await notifyInTx(tx, {
    businessId, kind: "forecast_daily_summary", title: "Daily purchasing summary", payload,
    body: `Stockout risks ${counts.stockouts} · Replenishments to review ${counts.replenishment} · Late purchase orders ${counts.supplierDelays}`,
    dedupeKey: `forecast-daily:${locationId}:${slot.day}`, dedupeWindow: "exact",
  }, false) !== null) sent++;
  if (!settings.weeklySummary) return sent;
  const key = `forecast-weekly:${locationId}:${slot.week}`;
  if ((await tx.execute(sql`SELECT 1 FROM notifications WHERE business_id=${businessId} AND dedupe_key=${key}`)).rows.length) return sent;
  const weekFrom = calendarDay(slot.week, -7);
  const { rows } = await tx.execute<{ days: number; peakStockouts: number; peakReplenishment: number; peakLate: number }>(sql`
    WITH days AS (
      SELECT left(metadata->>'slot',10) AS day, after_state AS counts
      FROM audit_log WHERE business_id=${businessId} AND location_id=${locationId} AND action='forecast_job.completed'
        AND metadata->>'source'='scheduled' AND left(metadata->>'slot',10)>=${weekFrom} AND left(metadata->>'slot',10)<${slot.week}
    )
    SELECT COUNT(DISTINCT day)::int AS days, COALESCE(MAX((counts->>'stockouts')::int),0) AS "peakStockouts",
      COALESCE(MAX((counts->>'replenishment')::int),0) AS "peakReplenishment",
      COALESCE(MAX((counts->>'supplierDelays')::int),0) AS "peakLate" FROM days
  `);
  const week = rows[0]!;
  const body = week.days
    ? `${weekFrom} to ${calendarDay(slot.week, -1)} · ${week.days} ${week.days === 1 ? "day" : "days"} measured. Daily peaks were ${week.peakStockouts} for stockout risk, ${week.peakReplenishment} for replenishment, and ${week.peakLate} for late orders.`
    : `No forecast runs were recorded for ${weekFrom} to ${calendarDay(slot.week, -1)}. Review today's forecast to start planning.`;
  if (await notifyInTx(tx, {
    businessId, kind: "forecast_weekly_summary", title: "Weekly inventory planning summary", payload, body,
    dedupeKey: key, dedupeWindow: "exact",
  }, false) !== null) sent++;
  return sent;
}

export async function runForecastJob(businessId: number, locationId: number, actorId: number | null = null, now = new Date()) {
  if (runningJobs >= 2) return "busy" as const;
  runningJobs++;
  try {
    return await runLockedForecastJob(businessId, locationId, actorId, now);
  } finally {
    runningJobs--;
  }
}

async function runLockedForecastJob(businessId: number, locationId: number, actorId: number | null, now: Date) {
  const connection = await pool.connect();
  let locked = false;
  let discardConnection = false;
  try {
    locked = (await connection.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1::int,$2::int) AS locked",
      [forecastJobLock, locationId])).rows[0]?.locked === true;
    if (!locked) return "busy" as const;
    // Keep the job on its lock holder. Waiting for a second pooled connection
    // here could deadlock concurrent jobs when every slot holds a lock.
    const lockedDb = drizzle(connection);
    const scope = (await readJobLocations(businessId, locationId, lockedDb))[0];
    if (!scope || actorId === null && !scope.settings.enabled) return "disabled" as const;
    const slot = forecastSlot(now, scope.timezone);
    const source = actorId === null ? "scheduled" as const : "manual" as const;
    const previous = (await readLatestRuns(businessId, source, locationId, lockedDb)).get(locationId) ?? null;
    const attempt = source === "scheduled" ? scheduledAttempt(slot.key, previous, now) :
      previous && now.valueOf() - Date.parse(previous.at) < manualCooldownMs ? null : 1;
    if (!attempt) return "not_due" as const;
    const info = { source, slot: slot.key, attempt, runId: randomUUID() };
    await lockedDb.transaction(tx => writeJobRun(tx, scope, "started", info, actorId));
    const result = await lockedDb.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      const results = await collectForecasts(tx, scope, slot.day);
      let sent = 0;
      if (scope.settings.enabled) {
        sent = await persistForecastAlerts(tx, scope, results.alerts.filter(({ kind }) => scope.settings.alerts.includes(kind)),
          results.indeterminate, now, info.runId);
        if (source === "scheduled") sent += await sendSummaries(tx, scope, slot, results.counts);
      }
      await writeJobRun(tx, scope, "completed", info, actorId, results.counts);
      return { forecasts: results.forecasts, sent };
    }, { isolationLevel: "repeatable read" }).catch(async (error) => {
      await lockedDb.transaction(tx => writeJobRun(tx, scope, "failed", info, actorId));
      console.error("Inventory forecast refresh failed.", { businessId, locationId, name: error instanceof Error ? error.name : "unknown" });
      return null;
    });
    if (!result) return "failed" as const;
    rememberScheduledForecasts(businessId, result.forecasts);
    if (result.sent) publishRealtime(businessId, null, { kind: "notification.created" });
    return "completed" as const;
  } finally {
    try {
      if (locked) await connection.query("SELECT pg_advisory_unlock($1::int,$2::int)", [forecastJobLock, locationId]);
    } catch {
      discardConnection = true;
    } finally {
      connection.release(discardConnection);
    }
  }
}

export async function runInventoryForecastSweeps(now = new Date()) {
  if (!env.jobsEnabled || sweeping) return;
  sweeping = true;
  try {
    const locations = await readJobLocations();
    const last = await readLatestRuns(undefined, "scheduled");
    for (const location of locations) {
      if (!location.settings.enabled || !scheduledAttempt(forecastSlot(now, location.timezone).key, last.get(location.locationId) ?? null, now)) continue;
      try { await runForecastJob(location.businessId, location.locationId, null, new Date()); }
      catch (error) { console.error("Inventory forecast sweep could not be completed.", { locationId: location.locationId, error }); }
    }
  } finally {
    sweeping = false;
  }
}

export async function getForecastJobMonitor(scope: JobLocation, canViewPurchases: boolean) {
  const history = await readJobHistory(scope);
  const alerts = await listForecastAlerts(scope, canViewPurchases);
  const lock = (await db.execute<{ running: boolean }>(sql`
    SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=${forecastJobLock}::oid
      AND objid=${scope.locationId}::oid AND objsubid=2 AND granted) AS running
  `)).rows[0]?.running ?? false;
  const latest = history.find((run) => run.status === "completed");
  return {
    schedulerEnabled: env.jobsEnabled, settings: scope.settings, timezone: scope.timezone, running: lock,
    lastCompletedAt: latest?.at ?? null, alerts,
    history: history.map((run) => ({
      ...run, status: run.status === "started" ? (lock && run === history[0] ? "running" : "interrupted") : run.status,
      counts: run.counts && { scanned: run.counts.scanned, forecasted: run.counts.forecasted, stockouts: run.counts.stockouts,
        replenishment: canViewPurchases ? run.counts.replenishment : null, supplierDelays: canViewPurchases ? run.counts.supplierDelays : null },
    })),
  };
}
