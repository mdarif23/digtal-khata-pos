import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { auditLog } from "../../db/schema/auditLog.js";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { lossPreventionRules as rules, lossPreventionAlerts as alerts, lossPreventionAlertOccurrences as occurrences,
  openAlertStatuses, alertStatuses, type AlertStatus } from "../../db/schema/lossPreventionAlerts.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { lockDetectionConfig } from "./detection.worker.js";
import { describeRule, ruleIds, severities, severityRank, storedRuleSettings, type RuleId } from "./rules.js";

export type Access = { businessId: number; actorId: number; locationIds: number[] | null; ruleKeys: RuleId[] };
const id = z.number().int().positive().max(2_147_483_647);
const queryId = z.coerce.number().int().positive().max(2_147_483_647);
export const ruleUpdateInput = z.strictObject({
  locationId: id.nullable(), enabled: z.boolean(), expectedRevision: z.number().int().min(0).max(2_147_483_646), settings: storedRuleSettings,
});
type RuleUpdate = z.infer<typeof ruleUpdateInput>;

const statusAction = {
  acknowledge: "acknowledged", review: "under_review", escalate: "escalated",
  resolve: "resolved", dismiss: "dismissed", false_positive: "false_positive", reopen: "under_review",
} as const;
const actions = ["acknowledge", "review", "escalate", "resolve", "dismiss", "false_positive", "reopen", "assign", "note", "request_documentation"] as const;
export const alertActionInput = z.strictObject({
  action: z.enum(actions), version: id,
  reason: z.string().trim().min(3).max(500),
  reviewerUserId: id.nullable().optional(),
}).refine((input) => (input.action === "assign") === (input.reviewerUserId !== undefined), "Specify a reviewer only when assigning an alert.");
type ReviewAction = z.infer<typeof alertActionInput>;
export const alertsQuery = z.object({
  status: z.enum(["open", "all", ...alertStatuses]).default("open"),
  minimumSeverity: z.enum(severities).optional(), ruleKey: z.enum(ruleIds).optional(),
  locationId: queryId.optional(), page: z.coerce.number().int().min(1).max(10_000).default(1),
});
type AlertFilters = z.output<typeof alertsQuery>;

const limit = 25;
const allowedLocations = (ids: number[] | null) => ids === null ? undefined : inArray(alerts.locationId, ids);
const permittedAlerts = (scope: Access) => and(eq(alerts.businessId, scope.businessId), inArray(rules.ruleKey, scope.ruleKeys), allowedLocations(scope.locationIds));
const scopedRule = (scope: Access, locationId: number | null) =>
  and(eq(rules.businessId, scope.businessId), locationId === null ? isNull(rules.locationId) : eq(rules.locationId, locationId));

export async function listDetectionConfigurations(scope: Access) {
  const data = await db.select().from(rules).where(and(
    eq(rules.businessId, scope.businessId), inArray(rules.ruleKey, scope.ruleKeys),
    scope.locationIds === null ? undefined : or(isNull(rules.locationId), inArray(rules.locationId, scope.locationIds)),
  )).orderBy(rules.ruleKey, rules.locationId);
  const recent = new Date(Date.now() - 30 * 86_400_000);
  const reviewed = await db.select({
    ruleId: alerts.ruleId, reviewed: sql<number>`count(*)::int`,
    falsePositives: sql<number>`count(*) filter (where ${alerts.status} = 'false_positive')::int`,
  }).from(alerts).innerJoin(rules, eq(rules.id, alerts.ruleId))
    .where(and(permittedAlerts(scope), inArray(alerts.status, ["resolved", "dismissed", "false_positive"]), gte(alerts.reviewedAt, recent)))
    .groupBy(alerts.ruleId);
  const byRule = new Map(reviewed.map((row) => [row.ruleId, row]));
  return data.map(({ updatedBy: _updatedBy, ...row }) => {
    const outcome = byRule.get(row.id);
    const reviewedCount = outcome?.reviewed ?? 0;
    const falsePositives = outcome?.falsePositives ?? 0;
    return { ...row, reviewedCount, falsePositives, reviewThreshold: reviewedCount >= 5 && falsePositives * 2 >= reviewedCount };
  });
}

export async function saveDetectionConfiguration(scope: Access, ruleKey: RuleId, input: RuleUpdate) {
  if (!scope.ruleKeys.includes(ruleKey)) throw new ForbiddenError("You do not have access to this rule.");
  assertLocationInScope(input.locationId, scope.locationIds);
  if (ruleKey === "branch_refund_rate" && input.settings.threshold > 100) throw new BadRequestError("A rate threshold cannot exceed 100 percent.");

  return db.transaction(async (tx) => {
    await lockDetectionConfig(tx, scope.businessId);
    if (input.locationId !== null) {
      const [location] = await tx.select({ id: locations.id }).from(locations)
        .where(and(eq(locations.businessId, scope.businessId), eq(locations.id, input.locationId)));
      if (!location) throw new NotFoundError("Location not found.");
    }
    const [prior] = await tx.select().from(rules).where(and(scopedRule(scope, input.locationId), eq(rules.ruleKey, ruleKey)));
    if ((prior?.revision ?? 0) !== input.expectedRevision) throw new ConflictError("This rule has changed. Refresh before saving.");
    if (prior?.enabled === input.enabled && sha256OfJson(prior.settings) === sha256OfJson(input.settings)) {
      return { id: prior.id, revision: prior.revision };
    }
    const changed = {
      enabled: input.enabled, settings: input.settings, updatedBy: scope.actorId, effectiveAt: sql`clock_timestamp()`,
    };
    const [saved] = prior
      ? await tx.update(rules).set({ ...changed, revision: prior.revision + 1 }).where(eq(rules.id, prior.id)).returning()
      : await tx.insert(rules).values({ ...changed, businessId: scope.businessId, locationId: input.locationId, ruleKey }).returning();
    if (!saved) throw new Error("Detection rule could not be saved.");
    await recordAuditInTx(tx, {
      businessId: scope.businessId, actorUserId: scope.actorId, locationId: input.locationId,
      action: "loss_prevention.rule.saved", entityType: "loss_prevention_rule", entityId: saved.id,
      beforeState: prior ? { enabled: prior.enabled, revision: prior.revision, settings: prior.settings } : null,
      afterState: { ruleKey, enabled: saved.enabled, revision: saved.revision, settings: saved.settings },
    });
    return { id: saved.id, revision: saved.revision };
  });
}

export async function listPreventionAlerts(scope: Access, filters: AlertFilters) {
  if (filters.locationId !== undefined) assertLocationInScope(filters.locationId, scope.locationIds);
  const status = filters.status === "open" ? inArray(alerts.status, [...openAlertStatuses])
    : filters.status === "all" ? undefined : eq(alerts.status, filters.status);
  const rows = await db.select({
    id: alerts.id, status: alerts.status, severity: alerts.severity, locationId: alerts.locationId, ruleKey: rules.ruleKey,
    name: sql<string>`${alerts.ruleSnapshot}->>'title'`, ruleRevision: alerts.ruleRevision, category: sql<string>`${alerts.ruleSnapshot}->>'category'`,
    occurrenceCount: alerts.occurrenceCount, lastSeenAt: alerts.lastSeenAt, reviewerName: sql<string | null>`(
      select full_name from users where id = ${alerts.reviewerUserId}
    )`,
  }).from(alerts).innerJoin(rules, and(eq(rules.id, alerts.ruleId), eq(rules.businessId, alerts.businessId)))
    .where(and(permittedAlerts(scope), status, filters.ruleKey ? eq(rules.ruleKey, filters.ruleKey) : undefined,
      filters.locationId !== undefined ? eq(alerts.locationId, filters.locationId) : undefined,
      filters.minimumSeverity !== undefined ? gte(alerts.severity, severityRank(filters.minimumSeverity)) : undefined))
    .orderBy(desc(alerts.severity), desc(alerts.lastSeenAt), desc(alerts.id)).limit(limit + 1).offset((filters.page - 1) * limit);
  return { rows: rows.slice(0, limit), hasNext: rows.length > limit };
}

async function getScopedAlert(executor: typeof db | Tx, scope: Access, alertId: number, forUpdate = false) {
  const query = executor.select({ alert: alerts, ruleKey: rules.ruleKey })
    .from(alerts).innerJoin(rules, and(eq(rules.id, alerts.ruleId), eq(rules.businessId, alerts.businessId)))
    .where(and(permittedAlerts(scope), eq(alerts.id, alertId)));
  const [row] = await (forUpdate ? query.for("update", { of: alerts }) : query);
  if (!row) throw new NotFoundError("Alert not found.");
  return row;
}

export async function getPreventionAlert(scope: Access, alertId: number) {
  const { alert, ruleKey } = await getScopedAlert(db, scope, alertId);
  const [evidence, history] = await Promise.all([
    db.select({ id: occurrences.id, detectedAt: occurrences.detectedAt, evidence: occurrences.evidence }).from(occurrences)
      .where(and(eq(occurrences.businessId, scope.businessId), eq(occurrences.ruleId, alert.ruleId), eq(occurrences.alertId, alertId)))
      .orderBy(desc(occurrences.id)).limit(25),
    db.select({ id: auditLog.id, recordedAt: auditLog.createdAt, actorUserId: auditLog.actorUserId, action: auditLog.action, metadata: auditLog.metadata })
      .from(auditLog).where(and(eq(auditLog.businessId, scope.businessId), eq(auditLog.entityType, "loss_prevention_alert"),
        eq(auditLog.entityId, alertId)))
      .orderBy(desc(auditLog.id)).limit(50),
  ]);
  const { fingerprint: _fingerprint, ...detail } = alert;
  const reviewActions = isOpenStatus(alert.status) ? ["note", "assign", "request_documentation", ...outgoing[alert.status]]
    : ["note", ...outgoing[alert.status]];
  return { ...detail, ruleKey, evidence, history, reviewActions };
}

/** Same membership, location, and role-union rules that gate access to the alert. */
export async function eligibleReviewers(executor: typeof db | Tx, businessId: number, permissions: readonly string[], locationId: number | null, userId?: number) {
  const needed = sql.join(permissions.map((value) => sql`(${value}::text)`), sql`, `);
  const result = await executor.execute<{ id: number; name: string }>(sql`
    select u.id, u.full_name as name
    from business_memberships bm join roles primary_role on primary_role.id = bm.role_id join users u on u.id = bm.user_id
    where bm.business_id = ${businessId} and bm.status = 'active' and u.is_active
      ${userId === undefined ? sql`` : sql`and u.id = ${userId}`}
      and (primary_role.slug = 'owner' or (
        ${locationId === null ? sql`false` : sql`exists (select 1 from user_location_assignments a where a.business_id = bm.business_id
          and a.user_id = u.id and a.location_id = ${locationId})`}
        and not exists (
          select 1 from (values ${needed}) required(permission)
          where not exists (
            select 1 from role_permissions rp join permissions p on p.id = rp.permission_id
            where p.key in (required.permission, '*') and (rp.role_id = bm.role_id or exists (
              select 1 from user_roles ur where ur.business_id = bm.business_id and ur.user_id = u.id and ur.role_id = rp.role_id
            ))
          )
        )
      ))
    order by u.full_name, u.id limit 100
  `);
  return result.rows;
}

const alertReviewerPermissions = (ruleKey: RuleId) => ["audit.view", "loss_prevention.review", describeRule(ruleKey).permission];

export async function listPreventionReviewers(scope: Access, alertId: number) {
  const { alert, ruleKey } = await getScopedAlert(db, scope, alertId);
  return eligibleReviewers(db, scope.businessId, alertReviewerPermissions(ruleKey), alert.locationId);
}

const outgoing: Record<AlertStatus, readonly (keyof typeof statusAction)[]> = {
  new: ["acknowledge", "review", "escalate", "resolve", "dismiss", "false_positive"],
  acknowledged: ["review", "escalate", "resolve", "dismiss", "false_positive"],
  under_review: ["escalate", "resolve", "dismiss", "false_positive"],
  escalated: ["review", "resolve", "dismiss", "false_positive"],
  resolved: ["reopen"], dismissed: ["reopen"], false_positive: ["reopen"],
};

function isStatusAction(action: typeof actions[number]): action is keyof typeof statusAction {
  return Object.hasOwn(statusAction, action);
}

function isOpenStatus(status: AlertStatus) {
  return status === "new" || status === "acknowledged" || status === "under_review" || status === "escalated";
}

export async function reviewPreventionAlert(scope: Access, alertId: number, input: ReviewAction) {
  const outcome = await db.transaction(async (tx) => {
    await lockDetectionConfig(tx, scope.businessId);
    const { alert, ruleKey } = await getScopedAlert(tx, scope, alertId, true);
    if (alert.version !== input.version) throw new ConflictError("This alert has changed. Refresh before reviewing.");
    const alreadyClosed = !isOpenStatus(alert.status);
    const action = input.action;
    const changesStatus = isStatusAction(action);
    let status = alert.status;
    if (changesStatus) {
      if (!outgoing[alert.status].includes(action)) throw new ConflictError("That action is unavailable in the current alert status.");
      status = statusAction[action];
    } else if (alreadyClosed && input.action !== "note") {
      throw new ConflictError("Reopen this alert before assigning it or requesting documentation.");
    }
    let reviewerUserId = alert.reviewerUserId;
    if (input.action === "assign") {
      reviewerUserId = input.reviewerUserId ?? null;
      if (reviewerUserId !== null && !(await eligibleReviewers(tx, scope.businessId, alertReviewerPermissions(ruleKey), alert.locationId, reviewerUserId)).length) {
        throw new BadRequestError("Select a reviewer with access to the alert and its location.");
      }
    }
    if (input.action === "reopen") {
      const [other] = await tx.select({ id: alerts.id }).from(alerts).where(and(eq(alerts.businessId, scope.businessId),
        eq(alerts.ruleId, alert.ruleId), eq(alerts.fingerprint, alert.fingerprint), ne(alerts.id, alert.id), inArray(alerts.status, [...openAlertStatuses])));
      if (other) throw new ConflictError("A newer alert for this finding is already open.");
    }
    const severity = input.action === "escalate" ? Math.max(alert.severity, severityRank("high")) : alert.severity;
    const updated = { status, severity, reviewerUserId, version: alert.version + 1,
      reviewedAt: changesStatus ? new Date() : alert.reviewedAt };
    await tx.update(alerts).set(updated).where(and(eq(alerts.businessId, scope.businessId), eq(alerts.id, alertId)));
    await recordAuditInTx(tx, {
      businessId: scope.businessId, actorUserId: scope.actorId, locationId: alert.locationId,
      entityType: "loss_prevention_alert", entityId: alertId, action: `loss_prevention.alert.${input.action}`,
      beforeState: { status: alert.status, reviewerUserId: alert.reviewerUserId, severity: alert.severity },
      afterState: { status, reviewerUserId, severity },
      metadata: { reason: input.reason, status, reviewerUserId, severity },
    });
    const asksForDocuments = input.action === "request_documentation";
    const recipient = asksForDocuments ? reviewerUserId ?? undefined : undefined;
    const notification = alert.ruleSnapshot.notify && (input.action === "escalate" || asksForDocuments) ? await notifyInTx(tx, {
      businessId: scope.businessId, kind: "loss_prevention_alert",
      ...(recipient !== undefined && { recipientUserId: recipient }),
      severity: asksForDocuments ? "info" : severity === 4 ? "critical" : "warning",
      title: asksForDocuments ? "Supporting documentation requested" : "Loss prevention alert escalated", body: alert.ruleSnapshot.title,
      payload: { alertId, ruleKey, locationId: alert.locationId },
      dedupeKey: `loss-prevention:${alertId}:${input.action}:${recipient ?? "all"}`,
    }, false) : null;
    return { ...updated, locationId: alert.locationId, notification, recipient };
  });
  if (outcome.notification) publishRealtime(scope.businessId, outcome.locationId, { kind: "notification.created" }, outcome.recipient);
  return { id: alertId, version: outcome.version, status: outcome.status };
}
