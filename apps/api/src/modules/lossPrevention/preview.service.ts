import { and, desc, eq, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import { auditLog as events } from "../../db/schema/auditLog.js";
import { db } from "../../db/schema/index.js";
import { assertLocationInScope } from "../../middleware/location.js";
import type { Tx } from "../../services/audit.js";
import { describeRule, eventDefinition, refundActions, prioritizeFinding, type PreviewSettings, type Severity } from "./rules.js";

export type FindingEvidence = {
  auditEventId: number | null;
  entityType: string;
  entityId: number | null;
  locationId: number | null;
  recordedAt: string | null;
  actual: number;
  expected: number | null;
  measuredValue: number;
  exposure: number | null;
  matches: number | null;
  sampleSize: number | null;
  approved: boolean;
  severity: Severity;
  priorityReason: string;
  windowFrom?: string;
  windowTo?: string;
};

const limit = 50;
const auditNumber = (key: string) => sql<number | null>`
  case when jsonb_typeof(${events.metadata}->${key}::text) = 'number' then (${events.metadata}->>${key}::text)::numeric end`;
const optionalAuditNumber = (key?: string) => key ? sql<number | null>`${auditNumber(key)}::float8` : sql<number | null>`null::float8`;

export async function previewDetectionRule(businessId: number, assigned: number[] | null, settings: PreviewSettings, asOf = new Date(), options: {
  executor?: Tx; eventId?: number; effectiveAt?: Date; severity?: Severity;
} = {}) {
  const rule = describeRule(settings.ruleId);
  const severity = options.severity ?? rule.severity;
  const executor = options.executor ?? db;
  if (settings.locationId !== undefined) assertLocationInScope(settings.locationId, assigned);
  const scope = settings.locationId !== undefined ? [settings.locationId] : assigned;
  const since = new Date(Math.max(asOf.getTime() - settings.days * 86_400_000, options.effectiveAt?.getTime() ?? 0));
  const result = (rows: FindingEvidence[], hasMore: boolean) => ({
    ruleId: settings.ruleId, name: rule.name, category: rule.category, version: rule.version, unit: rule.unit, threshold: settings.threshold,
    since: since.toISOString(), asOf: asOf.toISOString(), review: rule.review, limitation: rule.limitation, rows, hasMore,
  });
  if (scope?.length === 0) return result([], false);

  if (settings.ruleId === "branch_refund_rate") {
    const scopeClause = scope ? sql`and c.location_id in (${sql.join(scope.map((id) => sql`${id}`), sql`, `)})` : sql``;
    const actions = sql.join(refundActions.map((action) => sql`${action}`), sql`, `);
    const data = await executor.execute<{ locationId: number; matches: number; sampleSize: number; rate: number }>(sql`
      with cohort as (
        select c.location_id, c.entity_id as sale_id, min(c.created_at) as checked_out_at
        from audit_log c
        where c.business_id = ${businessId} and c.action = 'sale.create' and c.entity_type = 'sale'
          and c.entity_id is not null and c.location_id is not null
          and c.created_at >= ${since.toISOString()}::timestamptz and c.created_at <= ${asOf.toISOString()}::timestamptz
          ${scopeClause}
        group by c.location_id, c.entity_id
      ), rates as (
        select c.location_id, count(*)::int as sample_size,
          count(*) filter (where exists (
            select 1 from audit_log r where r.business_id = ${businessId} and r.location_id = c.location_id
              and r.entity_type = 'sale' and r.entity_id = c.sale_id and r.action in (${actions})
              and r.created_at >= c.checked_out_at and r.created_at <= ${asOf.toISOString()}::timestamptz
              ${settings.includeApproved ? sql`` : sql`and r.approval_id is null`}
          ))::int as matches
        from cohort c group by c.location_id having count(*) >= ${settings.minimumSamples}
      )
      select location_id as "locationId", matches, sample_size as "sampleSize",
        round(matches * 100.0 / sample_size, 4)::float8 as rate
      from rates where matches * 100.0 / sample_size >= ${settings.threshold}
      order by rate desc, location_id limit ${limit + 1}
    `);
    return result(data.rows.slice(0, limit).map((row) => ({
      auditEventId: null, entityType: "location", entityId: row.locationId, locationId: row.locationId, recordedAt: null,
      actual: row.rate, expected: null, measuredValue: row.rate, exposure: null, matches: row.matches, sampleSize: row.sampleSize,
      approved: false, severity: prioritizeFinding(severity, row.rate, settings.threshold, false).severity,
      priorityReason: row.rate >= settings.threshold * 2 ? "The branch rate reached twice the threshold." : "The rate met the configured threshold.",
    })), data.rows.length > limit);
  }

  const spec = eventDefinition(settings.ruleId);
  const rawMetric = auditNumber(spec.metric);
  let measured: SQL<number | null> = rawMetric;
  if (spec.metricMode === "absolute") measured = sql<number | null>`abs(${rawMetric})`;
  if (spec.metricMode === "sum" && spec.metricExtra) {
    const extra = auditNumber(spec.metricExtra);
    measured = sql<number | null>`case when ${rawMetric} is not null or ${extra} is not null
      then coalesce(${rawMetric}, 0) + coalesce(${extra}, 0) end`;
  }

  const data = await executor.select({
    auditEventId: events.id, entityType: events.entityType, entityId: events.entityId, locationId: events.locationId,
    recordedAt: events.createdAt,
    measuredValue: sql<number>`${measured}::float8`,
    actualValue: optionalAuditNumber(spec.actualField),
    expectedValue: optionalAuditNumber(spec.expectedField),
    approvalId: events.approvalId,
  }).from(events).where(and(
    eq(events.businessId, businessId), inArray(events.action, [...spec.actions]), gte(events.createdAt, since),
    options.eventId === undefined ? lte(events.createdAt, asOf) : undefined,
    scope ? inArray(events.locationId, scope) : undefined,
    settings.includeApproved ? undefined : isNull(events.approvalId),
    options.eventId === undefined ? undefined : eq(events.id, options.eventId),
    sql`${measured} >= ${settings.threshold}`,
  )).orderBy(desc(measured), desc(events.id)).limit(limit + 1);

  return result(data.slice(0, limit).map((row) => {
    const approved = row.approvalId !== null;
    return {
      auditEventId: row.auditEventId, entityType: row.entityType, entityId: row.entityId, locationId: row.locationId, recordedAt: row.recordedAt.toISOString(),
      actual: row.actualValue ?? row.measuredValue, expected: row.expectedValue ?? spec.baseline,
      measuredValue: row.measuredValue, exposure: spec.financiallyValued ? row.measuredValue : null,
      matches: null, sampleSize: null, approved, ...prioritizeFinding(severity, row.measuredValue, settings.threshold, approved),
    };
  }), data.length > limit);
}
