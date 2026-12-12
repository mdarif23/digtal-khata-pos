import { sql } from "drizzle-orm";
import { ForbiddenError } from "../../utils/handleError.js";
import { db } from "../../db/schema/index.js";
import { businessLocalDate } from "../../utils/money.js";
import { recordAuditInTx, type DbLike, type Tx } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { sendEmail } from "../../services/email/email.service.js";
import { env } from "../../config/env.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { calendarDaysBetween, formatCost } from "./inventoryHealth.calculations.js";
import { loadInventoryHealth, readHealthScope, summarizeHealth, type LoadedHealth } from "./inventoryHealth.service.js";
import { expiryRows, inventoryScore, overstockRows } from "./inventoryHealth.insights.js";
import { closedPeriod, readIncomingStock, readInsightLots, readLedgerEfficiency, stockKey } from "./inventoryHealth.insightQueries.js";
import { purchaseWarnings, stockBalance, type warningInput } from "./inventoryHealth.operations.js";
import { alertBucket, alertKinds, alertLabels, costAlertKinds, defaultAlertSettings, shouldNotify, type AlertKind, type AlertSettings } from "./inventoryHealth.monitorRules.js";
import type { z } from "zod";

const snapshotVersion = 1;
const tolerance = 1e-8;
const lockNamespace = 483114;
const monitoredValueKeys = ["inventoryValue", "deadStockValue", "slowStockValue", "overstockValue", "expiryRiskValue"] as const;
type ValueKey = typeof monitoredValueKeys[number];
type Counts = ReturnType<typeof summarizeHealth>["movementCounts"];
type Snapshot = Record<ValueKey, string> & {
  counts: Counts; score: number | null; incompleteCost: boolean; unknownExpiry: boolean; measuredOverstock: boolean;
};
type Alert = {
  locationId: number; kind: AlertKind; subject: string; fingerprint: string;
  title: string; detail: string; variantId?: number; destinationId?: number;
};
type AlertAccess = { cost: boolean; transfer: boolean; purchase: boolean };

export async function readAlertSettings(businessId: number, client: DbLike = db): Promise<AlertSettings> {
  const { rows } = await client.execute<{ settings: AlertSettings }>(sql`
    SELECT settings - 'forecastJobs' AS settings FROM inventory_health_monitor_settings WHERE business_id = ${businessId}
  `);
  return rows[0]?.settings ?? defaultAlertSettings;
}

export async function writeAlertSettings(businessId: number, userId: number, settings: AlertSettings, canChangeEmail: boolean) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockNamespace}, ${businessId})`);
    const before = await readAlertSettings(businessId, tx);
    if (!canChangeEmail && settings.emailSummary !== before.emailSummary) {
      throw new ForbiddenError("Only the owner can change email summary delivery.");
    }
    await tx.execute(sql`
      INSERT INTO inventory_health_monitor_settings (business_id, settings) VALUES (${businessId}, ${JSON.stringify(settings)}::jsonb)
      ON CONFLICT (business_id) DO UPDATE SET settings = inventory_health_monitor_settings.settings || EXCLUDED.settings
    `);
    await recordAuditInTx(tx, {
      businessId, actorUserId: userId, action: "inventory_health.alert_settings_updated", entityType: "inventory_health",
      beforeState: before, afterState: settings,
    });
    return settings;
  });
}

type StoredAlert = {
  location_id: number; kind: AlertKind; subject: string; last_sent_at: string | null; last_sent_fingerprint: string | null;
};

async function persistAlerts(tx: Tx, businessId: number, settings: AlertSettings, values: Alert[], now: Date, day: string, sweep: boolean) {
  const input = JSON.stringify(values);
  if (sweep) {
    // A resolved condition can recur after its existing cooldown.
    await tx.execute(sql`
      UPDATE inventory_health_alerts a SET active=false, last_sent_fingerprint=NULL
      WHERE a.business_id=${businessId} AND a.active
        AND a.kind = ANY(${sql.param(alertKinds.filter((kind) => kind !== "purchase_overstock"))}::text[])
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${input}::jsonb) AS v("locationId" integer, kind text, subject text)
          WHERE a.location_id=v."locationId" AND a.kind=v.kind AND a.subject=v.subject)
    `);
  }
  if (!values.length) return 0;
  const old = await tx.execute<StoredAlert>(sql`
    SELECT a.location_id, a.kind, a.subject, a.last_sent_at::text, a.last_sent_fingerprint FROM inventory_health_alerts a
    JOIN jsonb_to_recordset(${input}::jsonb) AS v("locationId" integer, kind text, subject text)
      ON a.location_id=v."locationId" AND a.kind=v.kind AND a.subject=v.subject
    WHERE a.business_id=${businessId}
  `);
  const byKey = new Map(old.rows.map((row) => [`${row.location_id}:${row.kind}:${row.subject}`, row]));
  const notifications = new Map<string, Alert[]>();
  const updates = values.map((value) => {
    const prior = byKey.get(`${value.locationId}:${value.kind}:${value.subject}`);
    const send = shouldNotify(value.fingerprint, prior ? {
      sentAt: prior.last_sent_at, lastFingerprint: prior.last_sent_fingerprint,
    } : undefined, now, settings.cooldownHours);
    if (send) {
      // Transfer groups keep the destination so notifications follow both branch assignments.
      const key = `${value.locationId}:${value.kind}:${value.destinationId ?? 0}`;
      const group = notifications.get(key) ?? [];
      group.push(value);
      notifications.set(key, group);
    }
    return {
      location_id: value.locationId, kind: value.kind, subject: value.subject, evidence: value,
      last_sent_at: send ? now.toISOString() : prior?.last_sent_at ?? null,
      last_sent_fingerprint: send ? value.fingerprint : prior?.last_sent_fingerprint ?? null,
    };
  });
  await tx.execute(sql`
    INSERT INTO inventory_health_alerts
      (business_id, location_id, kind, subject, evidence, active, last_seen_at, last_sent_at, last_sent_fingerprint)
    SELECT ${businessId}, v.location_id, v.kind, v.subject, v.evidence, true, ${now.toISOString()}::timestamptz, v.last_sent_at, v.last_sent_fingerprint
    FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb)
      AS v(location_id integer, kind text, subject text, evidence jsonb, last_sent_at timestamptz, last_sent_fingerprint text)
    ON CONFLICT (business_id, location_id, kind, subject) DO UPDATE SET
      evidence=EXCLUDED.evidence, active=true, last_seen_at=EXCLUDED.last_seen_at,
      last_sent_at=EXCLUDED.last_sent_at, last_sent_fingerprint=EXCLUDED.last_sent_fingerprint
  `);
  let count = 0;
  for (const [key, group] of notifications) {
    const { kind, locationId, destinationId } = group[0]!;
    const created = await notifyInTx(tx, {
      businessId, kind: "inventory_health", title: alertLabels[kind], severity: kind === "expired" || kind === "recall" ? "critical" : "warning",
      body: group.length === 1 ? group[0]!.title + " · " + group[0]!.detail : `${group.length} conditions to review in Inventory Health.`,
      payload: { inventoryKind: kind, locationId, ...(destinationId === undefined ? {} : { destinationId }) },
      dedupeKey: `inventory-health:${day}:${key}`,
    }, false);
    if (created !== null) count++;
  }
  return count;
}

type Incoming = Awaited<ReturnType<typeof readIncomingStock>>;
type Lots = Awaited<ReturnType<typeof readInsightLots>>;
type DetailedSnapshot = { metrics: Snapshot; proposed: Alert[] };

function collectSnapshot(rows: LoadedHealth["rows"], lots: Map<string, Lots>, incoming: Incoming, today: string,
  locationId: number, settings: AlertSettings, baseline: Snapshot | undefined): DetailedSnapshot {
  const expiry = expiryRows(rows, lots, today, Math.max(30, settings.expiryDays));
  const baselineExcess = overstockRows(rows, incoming, 30);
  const unknownExpiry = rows.some(({ fact }) => lots.get(stockKey(fact.locationId, fact.variantId))?.some((lot) => !lot.expiryKnown));
  const score = inventoryScore(rows, incoming, expiry.filter((row) => row.days <= 30), Number(unknownExpiry), 30, true).score;
  const counts = Object.fromEntries(
    ["dead_stock", "never_sold", "at_risk", "slow_moving", "new_product", "healthy", "fast_moving", "out_of_stock", "insufficient_data"]
      .map((classification) => [classification, 0]),
  ) as Counts;
  let known = 0n;
  let dead = 0n;
  let slow = 0n;
  const proposed: Alert[] = [];
  for (const { fact, metrics, classification, reason } of rows) {
    for (const lot of lots.get(stockKey(locationId, fact.variantId)) ?? []) {
      const base = { locationId, variantId: fact.variantId, title: fact.variantName, subject: String(lot.id) };
      if (lot.recalled) proposed.push({ ...base, kind: "recall", fingerprint: "active",
        detail: `Isolate recalled batch ${lot.batchNumber} and review its history.` });
      if (Number(lot.quarantined) > 0) proposed.push({ ...base, kind: "quarantine", fingerprint: String(lot.quarantined),
        detail: `Batch ${lot.batchNumber} has ${lot.quarantined} units on hold.` });
    }
    counts[classification]++;
    known += metrics.knownCost;
    const isSlow = classification === "at_risk" || classification === "slow_moving";
    const common = { locationId, subject: String(fact.variantId), variantId: fact.variantId, title: fact.variantName };
    if (classification === "dead_stock") {
      dead += metrics.availableCost;
      proposed.push({ ...common, kind: "dead_stock", fingerprint: "classified", detail: reason });
    }
    if (isSlow) {
      slow += metrics.availableCost;
      if (!metrics.mismatched && metrics.unpricedQuantity <= tolerance && Number(metrics.availableCost) / 1e6 >= settings.highValue) {
        proposed.push({ ...common, kind: "high_value_slow", fingerprint: alertBucket(Number(metrics.availableCost) / 1e6 / settings.highValue),
          detail: "Available stock cost exceeds the slow-stock threshold." });
      }
    }
  }
  for (const row of settings.coverageDays === 30 ? baselineExcess : overstockRows(rows, incoming, settings.coverageDays)) {
    if ((row.excess ?? 0) <= tolerance || !row.target) continue;
    proposed.push({ locationId, kind: "overstock", subject: String(row.variantId), variantId: row.variantId,
      title: row.variantName, fingerprint: alertBucket(row.available / row.target),
      detail: `Available stock exceeds the ${settings.coverageDays}-day demand target.` });
  }
  for (const row of expiry) {
    if (row.days >= 0 && row.days > settings.expiryDays) continue;
    if (row.days >= (row.minimumDays ?? 0) && row.days <= 30 && !row.recalled && row.quantity > Number(row.quarantined ?? 0)) {
      proposed.push({ locationId, kind: "markdown", subject: String(row.id), variantId: row.variantId,
        title: row.variantName, fingerprint: row.days <= 7 ? "seven-days" : "upcoming",
        detail: `Review demand and existing offers for batch ${row.batchNumber} before its ${row.expiryDate} expiry.` });
    }
    proposed.push({ locationId, kind: row.days < 0 ? "expired" : "upcoming_expiry", subject: String(row.id), variantId: row.variantId,
      title: row.variantName, fingerprint: row.days < 0 ? "expired" : row.days <= 7 ? "seven-days" : "upcoming",
      detail: `Batch expires on ${row.expiryDate}.` });
  }
  const incompleteCost = rows.some(({ metrics }) => metrics.mismatched || metrics.unpricedQuantity > tolerance);
  if (baseline && !baseline.incompleteCost && !incompleteCost) {
    const previous = BigInt(baseline.deadStockValue);
    const minimum = BigInt(Math.round(settings.capitalIncreasePercent * 100));
    if (dead > previous && (previous === 0n || (dead - previous) * 10_000n >= previous * minimum)) {
      proposed.push({ locationId, kind: "dead_capital", subject: "branch", title: "Dead stock capital increased",
        fingerprint: alertBucket(Number(dead) / Math.max(1, Number(previous))),
        detail: "Known dead stock capital rose above the configured change threshold since the previous capture." });
    }
  }
  if (baseline?.score != null && score !== null && baseline.score - score >= settings.scoreDrop) {
    proposed.push({ locationId, kind: "declining_score", subject: "branch", title: "Inventory health score declined",
      fingerprint: alertBucket((baseline.score - score) / settings.scoreDrop), detail: `Score fell from ${baseline.score} to ${score}.` });
  }
  return { proposed, metrics: {
    inventoryValue: String(known), deadStockValue: String(dead), slowStockValue: String(slow),
    overstockValue: String(baselineExcess.reduce((sum, row) => sum + (row.excessCost ?? 0n), 0n)),
    expiryRiskValue: String(expiry.filter((row) => row.days >= 0 && row.days <= 30)
      .reduce((sum, row) => sum + BigInt(row.costMicros ?? 0), 0n)),
    counts, score, incompleteCost, unknownExpiry, measuredOverstock: baselineExcess.some((row) => row.target !== null),
  } };
}

export async function captureInventoryHealth(businessId: number, now = new Date()) {
  const result = await db.transaction(async (tx) => {
    const lock = await tx.execute<{ acquired: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${lockNamespace}, ${businessId}) AS acquired`);
    if (!lock.rows[0]?.acquired) return null;
    const business = (await tx.execute<{ timezone: string; currency: string; verified_email: string | null }>(sql`
      SELECT b.timezone, b.currency, u.email AS verified_email FROM businesses b
      LEFT JOIN users u ON u.id=b.created_by_user_id AND u.is_active AND u.email_verified_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM business_memberships m JOIN roles r ON r.id=m.role_id
          WHERE m.business_id=b.id AND m.user_id=u.id AND m.status='active' AND r.slug='owner')
      WHERE b.id=${businessId} AND b.status='active'
    `)).rows[0];
    if (!business) return null;
    const day = businessLocalDate(now, business.timezone);
    const exists = await tx.execute(sql`SELECT 1 FROM inventory_health_snapshot_days WHERE business_id=${businessId} AND local_day=${day}::date`);
    if (exists.rows.length) return null;
    const scope = await tx.execute<{ id: number }>(sql`SELECT id FROM locations WHERE business_id=${businessId} AND status='active' ORDER BY id`);
    const ids = scope.rows.map((row) => row.id);
    if (!ids.length) return null;
    const settings = await readAlertSettings(businessId, tx);
    const health = await loadInventoryHealth(businessId, ids, now, undefined, undefined, tx);
    const layers = await readInsightLots(businessId, ids, business.timezone, tx, undefined, true);
    const incoming = await readIncomingStock(businessId, ids, tx);
    const lots = new Map<string, Lots>();
    for (const layer of layers) {
      const key = stockKey(layer.locationId, layer.variantId);
      const found = lots.get(key) ?? [];
      found.push(layer);
      lots.set(key, found);
    }
    const prior = await tx.execute<{ location_id: number; metrics: Snapshot }>(sql`
      SELECT DISTINCT ON (s.location_id) s.location_id, s.metrics FROM inventory_health_snapshots s
      JOIN inventory_health_snapshot_days d USING (business_id,local_day)
      WHERE s.business_id=${businessId} AND s.local_day < ${day}::date AND s.local_day >= ${day}::date - 7
        AND d.methodology_version=${snapshotVersion} AND d.currency=${business.currency} AND d.timezone=${business.timezone}
      ORDER BY s.location_id, s.local_day DESC
    `);
    const baselines = new Map(prior.rows.map((row) => [row.location_id, row.metrics]));
    const branchRows = new Map<number, LoadedHealth["rows"]>();
    for (const row of health.rows) {
      const rows = branchRows.get(row.fact.locationId) ?? [];
      rows.push(row);
      branchRows.set(row.fact.locationId, rows);
    }
    const proposals: Alert[] = [];
    const snapshots = ids.map((locationId) => {
      const snapshot = collectSnapshot(branchRows.get(locationId) ?? [], lots, incoming, day, locationId, settings, baselines.get(locationId));
      proposals.push(...snapshot.proposed);
      return { location_id: locationId, metrics: snapshot.metrics };
    });
    const overallScore = inventoryScore(health.rows, incoming, expiryRows(health.rows, lots, day, 30),
      layers.filter((lot) => !lot.expiryKnown).length, 30, true).score;
    const turnover = (await readLedgerEfficiency(businessId, closedPeriod(now.toISOString(), business.timezone, 30), business.timezone, tx)).metrics?.turnover ?? null;
    await tx.execute(sql`
      INSERT INTO inventory_health_snapshot_days
        (business_id,local_day,captured_at,timezone,currency,methodology_version,location_ids,score,turnover)
      VALUES (${businessId},${day}::date,${now.toISOString()}::timestamptz,${business.timezone},${business.currency},
        ${snapshotVersion},${sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::int[]`}, ${overallScore},${turnover})
    `);
    await tx.execute(sql`
      INSERT INTO inventory_health_snapshots (business_id,local_day,location_id,metrics)
      SELECT ${businessId}, ${day}::date, r.location_id, r.metrics
      FROM jsonb_to_recordset(${JSON.stringify(snapshots)}::jsonb) AS r(location_id integer, metrics jsonb)
    `);
    if (settings.enabled.includes("claim_due")) {
      const claims = await tx.execute<{ id: number; variant: number; location: number; batch: string; due: string; days: number }>(sql`
        WITH latest AS (SELECT DISTINCT ON (batch_id) id,kind,batch_id,quantity,due_on FROM inventory_batch_reviews
          WHERE business_id=${businessId} AND kind IN ('claim','withdraw') ORDER BY batch_id,id DESC)
        SELECT b.id,b.variant_id AS variant,b.location_id AS location,b.batch_number AS batch,r.due_on::text AS due,
          r.due_on-${day}::date AS days FROM latest r JOIN inventory_batches b ON b.id=r.batch_id AND b.business_id=${businessId}
        WHERE r.kind='claim' AND r.due_on<=${day}::date+7 AND b.location_id=ANY(${sql.param(ids)}::int[])
          AND r.quantity>0.00000001+COALESCE((SELECT SUM(quantity) FROM inventory_batch_reviews
            WHERE business_id=${businessId} AND batch_id=b.id AND kind='credit' AND id>r.id),0)`);
      for (const c of claims.rows) proposals.push({ kind:"claim_due",locationId:c.location,variantId:c.variant,
        subject:String(c.id),title:c.batch,fingerprint:c.due+(c.days<0?"late":c.days===0?"today":"soon"),
        detail:"Open supplier claim due "+c.due+"." });
    }
    if (settings.enabled.includes("transfer")) {
      const plan = await stockBalance(businessId, ids, "all", tx, health);
      for (const row of plan.proposals) {
        proposals.push({ kind: "transfer", locationId: row.fromId, destinationId: row.toId,
          subject: `${row.variantId}:${row.toId}`, variantId: row.variantId, fingerprint: alertBucket(row.quantity),
          title: row.variantName, detail: `Review ${row.quantity} units from ${row.fromName} to ${row.toName}.` });
      }
    }
    const active = proposals.filter((row) => settings.enabled.includes(row.kind));
    let sent = await persistAlerts(tx, businessId, settings, active, now, day, true);
    const weekday = new Date(day + "T00:00:00Z");
    weekday.setUTCDate(weekday.getUTCDate() - (weekday.getUTCDay() + 6) % 7);
    const dueSince = settings.summary === "weekly" ? weekday.toISOString().slice(0, 10) : day;
    let email: string | null = null;
    const digest = settings.summary !== "off" && (await tx.execute(sql`
      UPDATE inventory_health_monitor_settings SET last_summary_day=${day}::date
      WHERE business_id=${businessId} AND (last_summary_day IS NULL OR last_summary_day < ${dueSince}::date)
      RETURNING business_id
    `)).rows.length > 0;
    if (digest) {
      const counts = new Map<number, number>();
      for (const { kind, locationId } of active) {
        if (kind !== "transfer" && kind !== "claim_due" && !costAlertKinds.some((costKind) => costKind === kind)) {
          counts.set(locationId, (counts.get(locationId) ?? 0) + 1);
        }
      }
      for (const locationId of ids) {
        const count = counts.get(locationId) ?? 0;
        if (await notifyInTx(tx, {
          businessId, kind: "inventory_health", title: "Inventory Health summary", body: `${count} active stock conditions to review.`,
          payload: { locationId, inventoryKind: "summary" }, dedupeKey: `inventory-health-summary:${day}:${locationId}`,
        }, false) !== null) sent++;
      }
      if (settings.emailSummary) email = business.verified_email;
    }
    return { alerts: sent, email, day, conditions: active.length };
  }, { isolationLevel: "repeatable read" });
  if (result?.alerts) publishRealtime(businessId, null, { kind: "notification.created" });
  if (result?.email && env.emailProvider === "resend") {
    const message = `Inventory Health recorded ${result.conditions} active stock conditions on ${result.day}. Sign in to ezPos to review the details.`;
    const delivered = await sendEmail({ to: result.email, subject: "ezPos Inventory Health summary", text: message, html: `<p>${message}</p>` });
    if (!delivered.ok) console.error("Inventory Health summary email could not be delivered.", { businessId });
  }
  return result ? { captured: true, alerts: result.alerts } : { captured: false, alerts: 0 };
}

export async function runInventoryHealthSweeps(now = new Date()) {
  const { rows } = await db.execute<{ id: number }>(sql`
    SELECT b.id FROM businesses b
    WHERE status='active' AND EXISTS (SELECT 1 FROM locations l WHERE l.business_id=b.id AND l.status='active')
      AND NOT EXISTS (SELECT 1 FROM inventory_health_snapshot_days d WHERE d.business_id=b.id
        AND d.local_day=(${now.toISOString()}::timestamptz AT TIME ZONE b.timezone)::date)
    ORDER BY b.id
  `);
  for (const { id } of rows) {
    try { await captureInventoryHealth(id, now); }
    catch (error) { console.error("Inventory Health capture failed.", { businessId: id, error }); }
  }
}

export async function recordPurchaseOverstock(businessId: number, locationId: number, purchaseId: number,
  items: z.infer<typeof warningInput>["items"], now = new Date()) {
  const settings = await readAlertSettings(businessId);
  if (!settings.enabled.includes("purchase_overstock")) return;
  const quote = await purchaseWarnings(businessId, locationId, { items }, false, settings.coverageDays);
  const scope = await loadInventoryHealth(businessId, [], now);
  const candidates = quote.warnings.filter((row) => (row.currentExcess ?? 0) > tolerance)
    .map((row): Alert => ({ locationId, kind: "purchase_overstock", subject: String(row.variantId),
      variantId: row.variantId, fingerprint: String(purchaseId), title: row.variantName,
      detail: "A purchase order added stock beyond the current coverage target." }));
  const count = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockNamespace}, ${businessId})`);
    const current = await readAlertSettings(businessId, tx);
    return current.enabled.includes("purchase_overstock")
      ? persistAlerts(tx, businessId, current, candidates, now, businessLocalDate(now, scope.scope.timezone), false) : 0;
  });
  if (count) publishRealtime(businessId, null, { kind: "notification.created" });
}

export async function listInventoryAlerts(businessId: number, ids: number[], access: AlertAccess, accessible = ids) {
  if (!ids.length) return [];
  const config = await readAlertSettings(businessId);
  const kinds = config.enabled.filter((kind) =>
    (access.cost || !costAlertKinds.some((value) => value === kind)) &&
    (kind !== "transfer" || access.transfer) && (!["claim_due","purchase_overstock"].includes(kind) || access.purchase));
  if (!kinds.length) return [];
  const locations = sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::int[]`;
  const allowed = sql`ARRAY[${sql.join(accessible.map((id) => sql`${id}`), sql`, `)}]::int[]`;
  const { rows } = await db.execute<{ evidence: Alert; seen_at: string }>(sql`
    SELECT evidence, last_seen_at AS seen_at FROM inventory_health_alerts
    WHERE business_id=${businessId} AND active AND location_id=ANY(${allowed})
      AND (location_id=ANY(${locations}) OR (kind='transfer' AND (evidence->>'destinationId')::int=ANY(${locations})))
      AND EXISTS (SELECT 1 FROM locations l WHERE l.business_id=${businessId}
        AND l.id=inventory_health_alerts.location_id AND l.status='active')
      AND kind IN (${sql.join(kinds.map((kind) => sql`${kind}`), sql`, `)})
      AND (kind <> 'transfer' OR ((evidence->>'destinationId')::int=ANY(${allowed})
        AND EXISTS (SELECT 1 FROM locations l WHERE l.business_id=${businessId}
          AND l.id=(evidence->>'destinationId')::int AND l.status='active')))
      AND (kind <> 'purchase_overstock' OR last_seen_at > now() - interval '7 days')
    ORDER BY CASE WHEN kind='expired' THEN 0 ELSE 1 END, last_seen_at DESC, location_id, kind, subject LIMIT 100
  `);
  return rows.map(({ evidence: { fingerprint: _fingerprint, ...alert }, seen_at }) => ({ ...alert, seenAt: seen_at }));
}

export async function readInventoryTrends(businessId: number, ids: number[], days: number, cost: boolean, businessWide: boolean, finance: boolean) {
  const scope = await readHealthScope(businessId, ids, new Date());
  const today = businessLocalDate(new Date(scope.asOf), scope.timezone);
  if (!ids.length) return { ...scope, points: [] };
  const locations = sql`ARRAY[${sql.join([...ids].sort((a,b) => a-b).map((id) => sql`${id}`), sql`, `)}]::int[]`;
  const { rows } = await db.execute<{
    day: string; captured: string | null; version: number | null; currency: string | null; zone: string | null;
    location_count: number; metrics: Snapshot[]; score: number | null; turnover: number | null;
  }>(sql`
    SELECT cal.day::date::text AS day, d.captured_at AS captured, d.methodology_version AS version, d.currency, d.timezone AS zone,
           COUNT(s.location_id)::int AS location_count,
           COALESCE(jsonb_agg(s.metrics) FILTER (WHERE s.location_id IS NOT NULL), '[]'::jsonb) AS metrics,
           CASE WHEN ${businessWide} AND d.location_ids <@ ${locations} THEN d.score END AS score,
           CASE WHEN ${finance} AND ${businessWide} AND d.location_ids <@ ${locations} THEN d.turnover END AS turnover
    FROM generate_series(${today}::date - (${days}::int-1), ${today}::date, interval '1 day') AS cal(day)
    LEFT JOIN inventory_health_snapshot_days d ON d.business_id=${businessId} AND d.local_day=cal.day::date
    LEFT JOIN inventory_health_snapshots s ON s.business_id=d.business_id AND s.local_day=d.local_day AND s.location_id=ANY(${locations})
    GROUP BY cal.day, d.business_id, d.local_day ORDER BY cal.day
  `);
  return { ...scope, points: rows.map((row) => {
    const measured = row.location_count > 0 && row.version === snapshotVersion && row.currency === scope.currency && row.zone === scope.timezone;
    const values = Object.fromEntries(monitoredValueKeys.map((key) => [key,
      measured && cost && (key !== "overstockValue" || row.metrics.some((metrics) => metrics.measuredOverstock))
        ? formatCost(row.metrics.reduce((sum, item) => sum + BigInt(item[key]), 0n)) : null,
    ])) as Record<ValueKey, string | null>;
    const counts: Partial<Counts> = {};
    if (measured) {
      for (const branch of row.metrics) for (const key of Object.keys(branch.counts) as (keyof Counts)[]) {
        counts[key] = (counts[key] ?? 0) + branch.counts[key];
      }
    }
    return { day: row.day, capturedAt: measured ? row.captured : null, methodologyVersion: measured ? row.version : null,
      ...values, counts: measured ? counts : null, locationCount: measured ? row.location_count : 0,
      partialCosts: measured && row.metrics.some((metrics) => metrics.incompleteCost || metrics.unknownExpiry),
      score: cost && measured ? (row.location_count === 1 ? row.metrics[0]?.score ?? null : row.score) : null,
      turnover: cost && measured ? row.turnover : null };
  }) };
}
