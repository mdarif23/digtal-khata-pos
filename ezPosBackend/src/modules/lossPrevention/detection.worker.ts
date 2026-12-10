import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { auditLog } from "../../db/schema/auditLog.js";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import {
  lossPreventionRules as rules, lossPreventionAlerts as alerts, lossPreventionAlertOccurrences as occurrences, openAlertStatuses,
  type RuleSnapshot,
} from "../../db/schema/lossPreventionAlerts.js";
import type { Tx } from "../../services/audit.js";
import { claimAuditEvents, completeAuditEventInTx, retryAuditEvent, type AuditEventClaim } from "../../services/lossPreventionOutbox.js";
import { notifyInTx } from "../../services/notifications.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { previewDetectionRule, type FindingEvidence } from "./preview.service.js";
import { describeRule, eventDefinition, severityRank, type RuleId } from "./rules.js";

type Rule = typeof rules.$inferSelect;
type Publication = { businessId: number; locationId: number | null; notificationId: number };
const RATE_RULE = "branch_refund_rate";
const HOUR_MS = 3_600_000;
const MAX_BUSINESSES = 50;
let lastBusinessId = 0;
const lastCompletedRateHour = new Map<number, number>();

export async function lockDetectionConfig(tx: Tx, businessId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(20261214, ${businessId})`);
}

function scopeRule(rule: Rule) {
  return {
    ruleId: rule.ruleKey, threshold: rule.settings.threshold, days: rule.settings.days,
    minimumSamples: rule.settings.minimumSamples, includeApproved: rule.settings.includeApproved,
  };
}

function snapshot(rule: Rule): RuleSnapshot {
  const definition = describeRule(rule.ruleKey);
  return {
    ...rule.settings,
    definitionVersion: definition.version, title: definition.name, unit: definition.unit, category: definition.category,
    review: definition.review, limitation: definition.limitation,
  };
}

function effectiveRule(rows: Rule[], key: RuleId, locationId: number | null) {
  return rows.find((row) => row.ruleKey === key && row.locationId === locationId)
    ?? rows.find((row) => row.ruleKey === key && row.locationId === null);
}

/** Caller holds the business configuration lock. The event and the alert commit together. */
async function saveOccurrence(tx: Tx, rule: Rule, sourceKey: string, finding: FindingEvidence, now: Date): Promise<Publication | null> {
  const { businessId } = rule;
  const [previous] = await tx.select({ id: occurrences.id }).from(occurrences)
    .where(and(eq(occurrences.businessId, businessId), eq(occurrences.ruleId, rule.id), eq(occurrences.sourceKey, sourceKey)));
  if (previous) return null;

  const locationId = finding.locationId;
  const fingerprint = sha256OfJson([rule.revision, locationId, finding.entityType, finding.entityId ?? sourceKey]);
  const findingScope = and(eq(alerts.businessId, businessId), eq(alerts.ruleId, rule.id), eq(alerts.fingerprint, fingerprint));
  const [open] = await tx.select().from(alerts).where(and(findingScope, inArray(alerts.status, [...openAlertStatuses]))).for("update");
  const [closed] = open ? [] : await tx.select().from(alerts).where(findingScope).orderBy(desc(alerts.id)).limit(1).for("update");
  const coolingDown = closed?.reviewedAt && now.getTime() < closed.reviewedAt.getTime() + rule.settings.cooldownMinutes * 60_000;
  const related = open ?? (coolingDown ? closed : undefined);
  const severity = severityRank(finding.severity);

  let alertId: number;
  if (related) {
    alertId = related.id;
    await tx.update(alerts).set({
      lastSeenAt: sql`greatest(${alerts.lastSeenAt}, ${now.toISOString()}::timestamptz)`,
      occurrenceCount: sql`${alerts.occurrenceCount} + 1`,
      severity: open ? Math.max(severity, related.severity) : related.severity,
    }).where(and(eq(alerts.businessId, businessId), eq(alerts.id, alertId)));
  } else {
    const [alert] = await tx.insert(alerts).values({
      businessId, ruleId: rule.id, locationId, fingerprint, ruleRevision: rule.revision, ruleSnapshot: snapshot(rule),
      severity, firstSeenAt: now, lastSeenAt: now,
    }).returning({ id: alerts.id });
    if (!alert) throw new Error("The alert could not be recorded.");
    alertId = alert.id;
  }

  await tx.insert(occurrences).values({
    businessId, ruleId: rule.id, alertId, auditEventId: finding.auditEventId, sourceKey, evidence: finding, detectedAt: now,
  });
  if (!rule.settings.notify || (related && (!open || severity <= open.severity))) return null;
  const notificationId = await notifyInTx(tx, {
    businessId, kind: "loss_prevention_alert", title: open ? "Loss prevention alert priority increased" : "Loss prevention alert",
    body: describeRule(rule.ruleKey).name,
    severity: severity === 4 ? "critical" : severity >= 2 ? "warning" : "info",
    payload: { alertId, ruleKey: rule.ruleKey, locationId },
    dedupeWindow: "exact", dedupeKey: `loss-prevention:${alertId}:${severity}`,
  }, false);
  return notificationId ? { businessId, locationId, notificationId } : null;
}

function publishNotification(publication: Publication | null) {
  if (!publication) return;
  publishRealtime(publication.businessId, publication.locationId, { kind: "notification.created" });
}

async function processClaim(claim: AuditEventClaim) {
  const publication = await db.transaction(async (tx) => {
    await lockDetectionConfig(tx, claim.businessId);
    const [event] = await tx.select({
      action: auditLog.action, createdAt: auditLog.createdAt, locationId: auditLog.locationId,
    }).from(auditLog).where(and(eq(auditLog.businessId, claim.businessId), eq(auditLog.id, claim.auditEventId)));
    const candidates = event ? await tx.select().from(rules).where(and(eq(rules.businessId, claim.businessId),
      or(isNull(rules.locationId), event.locationId === null ? undefined : eq(rules.locationId, event.locationId)))) : [];
    let notification: Publication | null = null;
    if (event) {
      for (const key of new Set(candidates.map((row) => row.ruleKey))) {
        if (key === RATE_RULE || !eventDefinition(key).actions.includes(event.action)) continue;
        const rule = effectiveRule(candidates, key, event.locationId);
        if (!rule?.enabled || event.createdAt < rule.effectiveAt) continue;
        const applied = await previewDetectionRule(rule.businessId, null, scopeRule(rule), event.createdAt, {
          executor: tx, eventId: claim.auditEventId, effectiveAt: rule.effectiveAt, severity: rule.settings.severity,
        });
        const finding = applied.rows[0];
        if (finding) {
          notification = await saveOccurrence(tx, rule, `event:${claim.auditEventId}`, finding, new Date()) ?? notification;
        }
      }
    }
    await completeAuditEventInTx(tx, claim);
    return notification;
  });
  publishNotification(publication);
}

async function evaluateBranchRates(businessId: number, now: Date) {
  const candidates = await db.select().from(rules).where(and(eq(rules.businessId, businessId), eq(rules.ruleKey, RATE_RULE)));
  if (!candidates.some((row) => row.enabled)) return;
  const branches = await db.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.businessId, businessId), eq(locations.status, "active")));
  for (const { id: locationId } of branches) {
    const chosen = effectiveRule(candidates, RATE_RULE, locationId);
    if (!chosen?.enabled || chosen.effectiveAt > now) continue;
    const key = `hour:${locationId}:${Math.floor(now.getTime() / HOUR_MS)}`;
    // The expensive aggregation is read-only and runs outside the config lock.
    const [evaluated] = await db.select({ id: occurrences.id }).from(occurrences)
      .where(and(eq(occurrences.businessId, businessId), eq(occurrences.ruleId, chosen.id), eq(occurrences.sourceKey, key)));
    if (evaluated) continue;
    const result = await previewDetectionRule(businessId, [locationId], scopeRule(chosen), now, {
      effectiveAt: chosen.effectiveAt, severity: chosen.settings.severity,
    });
    const [finding] = result.rows;
    if (!finding) continue;
    const evidence = { ...finding, windowFrom: result.since, windowTo: result.asOf };
    const publication = await db.transaction(async (tx) => {
      await lockDetectionConfig(tx, businessId);
      const current = await tx.select().from(rules).where(and(eq(rules.businessId, businessId), eq(rules.ruleKey, RATE_RULE),
        or(isNull(rules.locationId), eq(rules.locationId, locationId))));
      const rule = effectiveRule(current, RATE_RULE, locationId);
      if (!rule?.enabled || rule.id !== chosen.id || rule.revision !== chosen.revision) return null;
      return saveOccurrence(tx, rule, key, evidence, now);
    });
    publishNotification(publication);
  }
}

export async function evaluateDetectionForBusiness(businessId: number, now = new Date()) {
  const enabled = await db.select().from(rules).where(and(eq(rules.businessId, businessId), eq(rules.enabled, true), lte(rules.effectiveAt, now)));
  const eventConfigs = enabled.filter(({ ruleKey }) => ruleKey !== RATE_RULE);
  if (eventConfigs.length) {
    const actions = [...new Set(eventConfigs.flatMap(({ ruleKey }) => ruleKey === RATE_RULE ? [] : [...eventDefinition(ruleKey).actions]))];
    const since = new Date(Math.min(...eventConfigs.map((rule) => rule.effectiveAt.getTime())));
    const claims = await claimAuditEvents(businessId, 50, { actions, since });
    for (const claim of claims) {
      try {
        await processClaim(claim);
      } catch (error) {
        await retryAuditEvent(claim);
        console.error("Loss prevention event evaluation failed", { id: claim.id, businessId, error: error instanceof Error ? error.name : "unknown" });
      }
    }
  }
  const hour = Math.floor(now.getTime() / HOUR_MS);
  if (enabled.some(({ ruleKey }) => ruleKey === RATE_RULE) && lastCompletedRateHour.get(businessId) !== hour) {
    await evaluateBranchRates(businessId, now);
    lastCompletedRateHour.set(businessId, hour);
  }
}

export async function runLossPreventionSweep() {
  const rows = await db.selectDistinct({ businessId: rules.businessId }).from(rules)
    .where(and(eq(rules.enabled, true), gt(rules.businessId, lastBusinessId))).orderBy(asc(rules.businessId)).limit(MAX_BUSINESSES);
  for (const { businessId } of rows) {
    try {
      await evaluateDetectionForBusiness(businessId);
    } catch (error) {
      console.error("Loss prevention sweep failed", { businessId, error: error instanceof Error ? error.name : "unknown" });
    }
    lastBusinessId = businessId;
  }
  if (rows.length < MAX_BUSINESSES) lastBusinessId = 0;
}
