import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { defaultAlertSettings, shouldNotify } from "../inventoryHealth/inventoryHealth.monitorRules.js";
import { defaultForecastJobSettings, forecastAlertKinds, forecastJobSettingsSchema,
  type ForecastAlertKind, type ForecastJobSettings, type JobStatus, type RunMarker } from "./forecastJobs.rules.js";

export const forecastJobLock = 483117;
const jobEntity = "forecast_refresh";
const actions = ["forecast_job.started", "forecast_job.completed", "forecast_job.failed"];
export type JobLocation = { businessId: number; locationId: number; timezone: string; settings: ForecastJobSettings };
export type JobRun = RunMarker & { source: "scheduled" | "manual"; runId: string; counts: JobCounts | null };
export type JobCounts = { scanned: number; forecasted: number; stockouts: number; replenishment: number; supplierDelays: number };
export type ForecastAlert = {
  kind: ForecastAlertKind; subject: string; title: string; detail: string; fingerprint: string;
  severity: "warning" | "critical"; variantId?: number; purchaseNumber?: string;
};

function parseSettings(raw: unknown) {
  const parsed = forecastJobSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : defaultForecastJobSettings;
}

export async function readJobLocations(businessId?: number, locationId?: number, executor: Pick<typeof db, "execute"> = db) {
  const { rows } = await executor.execute<Omit<JobLocation, "settings"> & { settings: unknown }>(sql`
    SELECT b.id AS "businessId", l.id AS "locationId", b.timezone, s.settings->'forecastJobs' AS settings
    FROM locations l JOIN businesses b ON b.id=l.business_id AND b.status='active'
    LEFT JOIN inventory_health_monitor_settings s ON s.business_id=b.id
    WHERE l.status='active'
      ${businessId === undefined ? sql`` : sql`AND b.id=${businessId}`}
      ${locationId === undefined ? sql`` : sql`AND l.id=${locationId}`}
    ORDER BY b.id, l.id
  `);
  return rows.map((row): JobLocation => ({ ...row, settings: parseSettings(row.settings) }));
}

export async function writeJobSettings(businessId: number, userId: number, settings: ForecastJobSettings) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${forecastJobLock}, -${businessId}::int)`);
    const previous = (await tx.execute<{ value: unknown }>(sql`
      SELECT settings->'forecastJobs' AS value FROM inventory_health_monitor_settings WHERE business_id=${businessId}
    `)).rows[0]?.value;
    await tx.execute(sql`
      INSERT INTO inventory_health_monitor_settings (business_id,settings)
      VALUES (${businessId}, ${JSON.stringify({ ...defaultAlertSettings, forecastJobs: settings })}::jsonb)
      ON CONFLICT (business_id) DO UPDATE
      SET settings=jsonb_set(inventory_health_monitor_settings.settings, '{forecastJobs}', EXCLUDED.settings->'forecastJobs')
    `);
    await recordAuditInTx(tx, { businessId, actorUserId: userId, action: "forecast_job.settings_updated",
      entityType: jobEntity, beforeState: parseSettings(previous), afterState: settings });
    return settings;
  });
}

export async function readLatestRuns(businessId: number | undefined, source: JobRun["source"], locationId?: number,
  executor: Pick<typeof db, "execute"> = db) {
  const { rows } = await executor.execute<JobRun & { locationId: number }>(sql`
    SELECT DISTINCT ON (location_id) location_id AS "locationId", replace(action,'forecast_job.','') AS status,
      created_at::text AS at, metadata->>'slot' AS slot, (metadata->>'attempt')::int AS attempt,
      request_id AS "runId", metadata->>'source' AS source, after_state AS counts
    FROM audit_log WHERE action=ANY(${sql.param(actions)}::text[]) AND entity_type=${jobEntity}
      ${businessId === undefined ? sql`` : sql`AND business_id=${businessId}`}
      ${locationId === undefined ? sql`AND created_at >= now() - INTERVAL '2 days'` : sql`AND location_id=${locationId}`}
      AND metadata->>'source'=${source}
    ORDER BY location_id, id DESC
  `);
  return new Map(rows.map(({ locationId, ...row }) => [locationId, row]));
}

export async function readJobHistory(scope: JobLocation) {
  const { rows } = await db.execute<JobRun>(sql`
    SELECT status, at, slot, attempt, "runId", source, counts
    FROM (SELECT DISTINCT ON (request_id) id, replace(action,'forecast_job.','') AS status,
      created_at::text AS at, metadata->>'slot' AS slot, (metadata->>'attempt')::int AS attempt,
      request_id AS "runId", metadata->>'source' AS source, after_state AS counts
      FROM audit_log WHERE business_id=${scope.businessId} AND location_id=${scope.locationId}
        AND action=ANY(${sql.param(actions)}::text[]) AND entity_type=${jobEntity}
      ORDER BY request_id, id DESC) runs ORDER BY id DESC LIMIT 20
  `);
  return rows;
}

export async function writeJobRun(
  tx: DbLike, scope: JobLocation, status: JobStatus,
  info: Omit<JobRun, "at" | "status" | "counts">, actorId: number | null, counts?: JobCounts,
) {
  await recordAuditInTx(tx, {
    businessId: scope.businessId, locationId: scope.locationId, actorUserId: actorId, action: `forecast_job.${status}`,
    entityType: jobEntity, entityId: scope.locationId, requestId: info.runId, metadata: { slot: info.slot, attempt: info.attempt, source: info.source },
    useWallClock: true,
    ...(counts ? { afterState: counts } : {}),
  });
}

export async function persistForecastAlerts(
  tx: DbLike, scope: JobLocation, values: ForecastAlert[], indeterminate: string[], now: Date, runId: string,
) {
  const { businessId, locationId, settings } = scope;
  const input = JSON.stringify(values);
  await tx.execute(sql`
    UPDATE inventory_health_alerts a SET active=false, last_sent_fingerprint=NULL
    WHERE a.business_id=${businessId} AND a.location_id=${locationId} AND a.active
      AND a.kind=ANY(${sql.param(forecastAlertKinds)}::text[])
      AND NOT ((a.kind='forecast_stockout' OR a.kind='forecast_replenishment')
        AND a.kind=ANY(${sql.param(settings.alerts)}::text[]) AND a.subject=ANY(${sql.param(indeterminate)}::text[]))
      AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${input}::jsonb) AS v(kind text, subject text)
        WHERE a.kind=v.kind AND a.subject=v.subject)
  `);
  if (!values.length) return 0;
  const { rows } = await tx.execute<{ kind: string; subject: string; sentAt: string | null; lastFingerprint: string | null }>(sql`
    SELECT a.kind, a.subject, a.last_sent_at::text AS "sentAt", a.last_sent_fingerprint AS "lastFingerprint"
    FROM inventory_health_alerts a JOIN jsonb_to_recordset(${input}::jsonb) AS v(kind text, subject text)
      ON a.kind=v.kind AND a.subject=v.subject
    WHERE a.business_id=${businessId} AND a.location_id=${locationId}
  `);
  const prior = new Map(rows.map((row) => [`${row.kind}:${row.subject}`, row]));
  const groups = new Map<ForecastAlertKind, ForecastAlert[]>();
  const changes = values.map((value) => {
    const old = prior.get(`${value.kind}:${value.subject}`);
    const send = shouldNotify(value.fingerprint, old, now, settings.cooldownHours);
    if (send) {
      const group = groups.get(value.kind) ?? [];
      group.push(value);
      groups.set(value.kind, group);
    }
    return { kind: value.kind, subject: value.subject, evidence: value,
      sent_at: send ? now.toISOString() : old?.sentAt ?? null,
      fingerprint: send ? value.fingerprint : old?.lastFingerprint ?? null };
  });
  await tx.execute(sql`
    INSERT INTO inventory_health_alerts (business_id,location_id,kind,subject,evidence,active,last_seen_at,last_sent_at,last_sent_fingerprint)
    SELECT ${businessId},${locationId},r.kind,r.subject,r.evidence,true,${now.toISOString()}::timestamptz,r.sent_at,r.fingerprint
    FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS r(kind text,subject text,evidence jsonb,sent_at timestamptz,fingerprint text)
    ON CONFLICT (business_id,location_id,kind,subject) DO UPDATE SET evidence=EXCLUDED.evidence, active=true,
      last_seen_at=EXCLUDED.last_seen_at, last_sent_at=EXCLUDED.last_sent_at, last_sent_fingerprint=EXCLUDED.last_sent_fingerprint
  `);
  let sent = 0;
  const titles: Record<ForecastAlertKind, string> = {
    forecast_stockout: "Forecast stockout risk", forecast_replenishment: "Replenishment to review", forecast_supplier_delay: "Supplier delivery delay",
  };
  for (const [kind, group] of groups) {
    const first = group[0]!;
    if (await notifyInTx(tx, {
      businessId, kind, title: titles[kind], severity: group.some(({ severity }) => severity === "critical") ? "critical" : "warning",
      body: group.length === 1 ? `${first.title}. ${first.detail}` : `${group.length} new or changed conditions at this location.`,
      payload: { locationId, ...(group.length === 1 && first.variantId ? { variantId: first.variantId } : {}) },
      dedupeKey: `forecast-alert:${locationId}:${kind}:${runId}`, dedupeWindow: "exact",
    }, false) !== null) sent++;
  }
  return sent;
}

export async function listForecastAlerts(scope: JobLocation, canViewPurchases: boolean) {
  if (!scope.settings.enabled) return [];
  const kinds = scope.settings.alerts.filter((kind) => canViewPurchases || kind === "forecast_stockout");
  const { rows } = await db.execute<{ evidence: ForecastAlert; observedAt: string }>(sql`
    SELECT evidence, last_seen_at::text AS "observedAt" FROM inventory_health_alerts
    WHERE business_id=${scope.businessId} AND location_id=${scope.locationId}
      AND active AND kind=ANY(${sql.param(kinds)}::text[])
    ORDER BY (evidence->>'severity'='critical') DESC, last_seen_at DESC, kind, subject LIMIT 100
  `);
  return rows.map(({ evidence: { fingerprint: _fingerprint, ...alert }, observedAt }) => ({ ...alert, observedAt }));
}
