import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { auditLog } from "../../db/schema/auditLog.js";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { lossPreventionAlerts, lossPreventionRules } from "../../db/schema/lossPreventionAlerts.js";
import {
  lossPreventionCases as cases, lossPreventionCaseAlerts as caseAlerts, lossPreventionCaseAmounts as amounts,
  lossPreventionCaseRecords as records, lossPreventionCaseSources as sources, caseSourceKinds,
} from "../../db/schema/lossPreventionCases.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";
import { requireFinancialApproval } from "../finance/financialLossPolicy.js";
import { getSaleReceipt } from "../sales/sales.service.js";
import { eligibleReviewers } from "./alerts.service.js";
import { caseCategories, caseOutcomes, casePriorities, caseStatuses, resolveCaseTransition } from "./investigation.policy.js";
import { can, resolveCaseSource, type CaseAccess } from "./investigation.sources.js";
import { describeRule } from "./rules.js";

const caseView = "loss_prevention.case_view";
const caseManage = "loss_prevention.case_manage";
const caseConfirm = "loss_prevention.case_confirm";
const caseEvidence = "loss_prevention.case_evidence";
const decisionOperation = "loss_prevention.case_decision";
const entityType = "loss_prevention_case";
const pageSize = 25;
const reviewerPermissions = ["audit.view", caseView, caseManage];

async function requireCaseDecisionApproval(tx: Tx, scope: CaseAccess, row: Case, identity: Record<string, unknown>, token?: string) {
  const approval = await requireFinancialApproval(tx, { ...scope, locationId: row.locationId }, decisionOperation, identity, token);
  const eligible = await eligibleReviewers(tx, scope.businessId, [caseConfirm], row.locationId, approval.approverUserId);
  if (!eligible.length) throw new ForbiddenError("The manager's investigation approval permission is no longer active.");
  return approval;
}

export const caseId = z.coerce.number().int().positive().max(2_147_483_647);
const id = z.number().int().positive().max(2_147_483_647);
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/);
const reason = z.string().trim().min(3).max(2000);
const token = z.string().regex(/^[0-9a-f]{48}$/).optional();

export const caseFilters = z.strictObject({
  from: z.iso.date().optional(), to: z.iso.date().optional(), locationId: caseId.optional(), category: z.enum(caseCategories).optional(),
  outcome: z.enum(caseOutcomes).optional(), status: z.enum(caseStatuses).optional(), page: z.coerce.number().int().min(1).max(1000).default(1),
}).refine((value) => !value.from || !value.to || value.from <= value.to, "Choose a valid date range.");
export const caseCreate = z.strictObject({
  locationId: id.nullable(), title: z.string().trim().min(3).max(160), description: reason, incidentDate: z.iso.date(),
  category: z.enum(caseCategories), priority: z.enum(casePriorities).default("normal"), potentialExposure: money.nullable().default(null),
  preventedExposure: money.nullable().default(null),
});
const mutation = { version: id, reason };
export const caseAction = z.discriminatedUnion("action", [
  z.strictObject({ ...mutation, action: z.enum(["review", "escalate", "reopen", "note", "corrective_action"]) }),
  z.strictObject({ ...mutation, action: z.literal("close"), outcome: z.enum(caseOutcomes), approvalToken: token }),
  z.strictObject({ ...mutation, action: z.literal("assign"), reviewerUserId: id.nullable() }),
  z.strictObject({ ...mutation, action: z.literal("priority"), priority: z.enum(casePriorities) }),
  z.strictObject({ ...mutation, action: z.literal("corrective_action_completed"), recordId: id }),
]);
export const caseLinkAlert = z.strictObject({ version: id, alertId: id });
export const caseLinkSource = z.strictObject({ version: id, sourceType: z.enum(caseSourceKinds), sourceId: id });
export const caseFinancialAction = z.discriminatedUnion("kind", [
  z.strictObject({ ...mutation, kind: z.enum(["confirmed_loss", "recovery"]), sourceLinkId: id, amount: money, effectiveDate: z.iso.date(),
    idempotencyKey: z.string().trim().min(8).max(80), approvalToken: token }),
  z.strictObject({ ...mutation, kind: z.literal("reversal"), originalAmountId: id, effectiveDate: z.iso.date(),
    idempotencyKey: z.string().trim().min(8).max(80), approvalToken: token }),
]);

type Case = typeof cases.$inferSelect;
type Filter = z.output<typeof caseFilters>;
const allowedLocations = (scope: CaseAccess) => scope.locationIds === null ? undefined : inArray(cases.locationId, scope.locationIds);
const caseScope = (scope: CaseAccess) => and(eq(cases.businessId, scope.businessId), allowedLocations(scope));

function requireCasePermission(scope: CaseAccess, ...permissions: string[]) {
  if (!permissions.every((permission) => can(scope, permission))) throw new ForbiddenError("Investigation permission is required.");
}

export async function getInvestigation(scope: CaseAccess, id: number, tx?: Tx, lock = false) {
  requireCasePermission(scope, caseView);
  const query = (tx ?? db).select().from(cases).where(and(caseScope(scope), eq(cases.id, id))).limit(1);
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new NotFoundError("Investigation case not found.");
  return row;
}

export function caseAudit(tx: Tx, scope: CaseAccess, row: Pick<Case, "id" | "locationId">, action: string,
  metadata: Record<string, unknown> = {}, approvalId?: number) {
  return recordAuditInTx(tx, { businessId: scope.businessId, actorUserId: scope.actorId, locationId: row.locationId, entityType,
    entityId: row.id, action: `loss_prevention.case.${action}`, metadata, approvalId: approvalId ?? null });
}

function assertVersion(row: Case, version: number) {
  if (row.version !== version) throw new ConflictError("This case changed. Refresh it before saving.", "CASE_VERSION_CONFLICT");
}

async function updateCase(tx: Tx, row: Case, patch: Partial<Case> = {}) {
  const [updated] = await tx.update(cases).set({ ...patch, version: row.version + 1, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(cases.id, row.id), eq(cases.businessId, row.businessId))).returning();
  if (!updated) throw new ConflictError("The case changed during this operation.");
  return updated;
}

export async function createInvestigation(scope: CaseAccess, input: z.output<typeof caseCreate>) {
  requireCasePermission(scope, caseView, caseManage);
  assertLocationInScope(input.locationId, scope.locationIds);
  return db.transaction(async (tx) => {
    if (input.locationId !== null) {
      const [location] = await tx.select({ id: locations.id }).from(locations)
        .where(and(eq(locations.id, input.locationId), eq(locations.businessId, scope.businessId)));
      if (!location) throw new NotFoundError("Case location not found.");
    }
    const [created] = await tx.insert(cases).values({ ...input, businessId: scope.businessId, createdBy: scope.actorId }).returning();
    if (!created) throw new ConflictError("The case could not be created.");
    await caseAudit(tx, scope, created, "created", { priority: created.priority, category: created.category });
    return created;
  });
}

export async function listCaseReviewers(scope: CaseAccess, id: number) {
  requireCasePermission(scope, caseManage);
  const row = await getInvestigation(scope, id);
  return eligibleReviewers(db, scope.businessId, reviewerPermissions, row.locationId);
}

export async function changeInvestigation(scope: CaseAccess, id: number, input: z.output<typeof caseAction>) {
  requireCasePermission(scope, caseManage);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    assertVersion(row, input.version);
    let patch: Partial<Case> = {};
    let approvalId: number | undefined;
    let kind: typeof records.$inferInsert.kind = "decision";
    let previousId: number | undefined;

    switch (input.action) {
      case "assign":
        if (row.status === "closed") throw new ConflictError("Reopen the case before assigning it.");
        if (input.reviewerUserId !== null && !(await eligibleReviewers(tx, scope.businessId, reviewerPermissions, row.locationId, input.reviewerUserId)).length) {
          throw new BadRequestError("The reviewer needs active membership, case permissions and access to this location.");
        }
        patch = { reviewerUserId: input.reviewerUserId };
        break;
      case "priority":
        if (row.status === "closed") throw new ConflictError("Reopen the case before changing priority.");
        patch = { priority: input.priority };
        break;
      case "note":
      case "corrective_action": kind = input.action; break;
      case "corrective_action_completed": {
        const [action] = await tx.select({ id: records.id }).from(records).where(and(eq(records.businessId, scope.businessId),
          eq(records.caseId, id), eq(records.id, input.recordId), eq(records.kind, "corrective_action")));
        if (!action) throw new NotFoundError("Corrective action not found.");
        const [completed] = await tx.select({ id: records.id }).from(records).where(and(eq(records.businessId, scope.businessId), eq(records.caseId, id), eq(records.previousId, action.id)));
        if (completed) throw new ConflictError("This corrective action is already completed.");
        previousId = action.id;
        kind = input.action;
        break;
      }
      default: {
        const fraud = input.action === "close" && input.outcome === "confirmed_fraud";
        const change = input.action === "close" ? { action: input.action, outcome: input.outcome } : { action: input.action };
        const next = resolveCaseTransition(row.status, change, can(scope, caseConfirm));
        if (fraud) {
          const approval = await requireCaseDecisionApproval(tx, scope, row,
            { caseId: id, version: input.version, action: input.action, outcome: input.outcome, reason: input.reason }, input.approvalToken);
          approvalId = approval.id;
        }
        patch = { ...next, approvalId: approvalId ?? null, decidedBy: next.outcome ? scope.actorId : null,
          decidedAt: next.outcome ? new Date() : null, closedAt: next.outcome ? new Date() : null };
      }
    }

    const [entry] = await tx.insert(records).values({ businessId: scope.businessId, caseId: id, actorUserId: scope.actorId, kind,
      previousId: previousId ?? null, body: input.reason }).returning({ id: records.id });
    const updated = await updateCase(tx, row, patch);
    await caseAudit(tx, scope, row, input.action, { recordId: entry?.id, previousId, status: updated.status, previousStatus: row.status,
      outcome: updated.outcome, previousOutcome: row.outcome, reviewerUserId: updated.reviewerUserId, previousReviewerUserId: row.reviewerUserId,
      priority: updated.priority, previousPriority: row.priority }, approvalId);
    return updated;
  });
}

export async function attachCaseAlert(scope: CaseAccess, id: number, input: z.output<typeof caseLinkAlert>) {
  requireCasePermission(scope, caseManage, caseEvidence);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    const [alert] = await tx.select({ ruleId: lossPreventionAlerts.ruleId, locationId: lossPreventionAlerts.locationId, rule: lossPreventionRules.ruleKey })
      .from(lossPreventionAlerts).innerJoin(lossPreventionRules, and(eq(lossPreventionRules.businessId, scope.businessId), eq(lossPreventionRules.id, lossPreventionAlerts.ruleId)))
      .where(and(eq(lossPreventionAlerts.businessId, scope.businessId), eq(lossPreventionAlerts.id, input.alertId)));
    if (!alert || (row.locationId !== null && alert.locationId !== row.locationId) || !can(scope, describeRule(alert.rule).permission)) throw new NotFoundError("Alert not found.");
    assertLocationInScope(alert.locationId, scope.locationIds);
    const filter = and(eq(caseAlerts.businessId, scope.businessId), eq(caseAlerts.alertId, input.alertId));
    const [prior] = await tx.select().from(caseAlerts).where(filter);
    if (prior?.caseId === id) return { id: prior.id, version: row.version };
    if (prior) throw new ConflictError("This alert is already linked to an investigation.");
    assertVersion(row, input.version);
    const [link] = await tx.insert(caseAlerts).values({ businessId: scope.businessId, caseId: id, alertId: input.alertId,
      ruleId: alert.ruleId, linkedBy: scope.actorId }).onConflictDoNothing().returning({ id: caseAlerts.id });
    if (!link) throw new ConflictError("This alert is already linked to an investigation.");
    const updated = await updateCase(tx, row);
    await caseAudit(tx, scope, row, "alert_linked", { linkId: link.id });
    return { id: link.id, version: updated.version };
  });
}

export async function attachCaseSource(scope: CaseAccess, id: number, input: z.output<typeof caseLinkSource>) {
  requireCasePermission(scope, caseManage, caseEvidence);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    const resolved = await resolveCaseSource(tx, scope, row.locationId, input.sourceType, input.sourceId);
    const [prior] = await tx.select({ id: sources.id }).from(sources).where(and(eq(sources.businessId, scope.businessId), eq(sources.caseId, id),
      eq(sources.sourceType, input.sourceType), eq(sources.sourceId, input.sourceId)));
    if (prior) return { id: prior.id, version: row.version };
    assertVersion(row, input.version);
    const [link] = await tx.insert(sources).values({ businessId: scope.businessId, caseId: id, sourceType: input.sourceType,
      sourceId: input.sourceId, linkedBy: scope.actorId, journalEntryId: resolved.journal?.id ?? null }).returning({ id: sources.id });
    if (!link) throw new ConflictError("The source could not be linked.");
    const updated = await updateCase(tx, row);
    await caseAudit(tx, scope, row, "source_linked", { linkId: link.id });
    return { id: link.id, version: updated.version };
  });
}

// Start with one row per case amount. A posted source reversal or a case
// reversal deactivates its original amount exactly once, even if both exist.
const activeAmounts = sql`a.kind in ('confirmed_loss', 'recovery')
  AND NOT EXISTS (SELECT 1 FROM loss_prevention_case_amounts r WHERE r.business_id = a.business_id AND r.case_id = a.case_id AND r.original_amount_id = a.id)
  AND (a.journal_entry_id IS NULL OR EXISTS (SELECT 1 FROM journal_entries j
    WHERE j.business_id = a.business_id AND j.id = a.journal_entry_id AND j.status = 'posted'))`;

function amountTotal(kind: "confirmed_loss" | "recovery") {
  return sql<string>`(SELECT coalesce(sum(a.amount), 0)::numeric(24,2) FROM loss_prevention_case_amounts a
    WHERE a.business_id = ${cases.businessId} AND a.case_id = ${cases.id} AND a.kind = ${kind} AND ${activeAmounts})`;
}

const confirmedLoss = amountTotal("confirmed_loss");
const recovered = amountTotal("recovery");

function filteredCases(scope: CaseAccess, input: Filter) {
  if (input.locationId !== undefined) assertLocationInScope(input.locationId, scope.locationIds);
  return and(caseScope(scope), input.locationId === undefined ? undefined : eq(cases.locationId, input.locationId),
    input.from === undefined ? undefined : gte(cases.incidentDate, input.from), input.to === undefined ? undefined : lte(cases.incidentDate, input.to),
    input.category === undefined ? undefined : eq(cases.category, input.category), input.outcome === undefined ? undefined : eq(cases.outcome, input.outcome),
    input.status === undefined ? undefined : eq(cases.status, input.status));
}

async function caseReportRows(tx: Tx, scope: CaseAccess, filters: Filter, limit: number, offset: number) {
  return tx.select({ id: cases.id, title: cases.title, locationId: cases.locationId, incidentDate: cases.incidentDate, priority: cases.priority,
    category: cases.category, status: cases.status, outcome: cases.outcome, reviewerUserId: cases.reviewerUserId, potentialExposure: cases.potentialExposure,
    preventedExposure: cases.preventedExposure, confirmedLoss, recovered, netConfirmedLoss: sql<string>`(${confirmedLoss} - ${recovered})::numeric(24,2)` })
    .from(cases).where(filteredCases(scope, filters)).orderBy(desc(cases.incidentDate), desc(cases.id)).limit(limit).offset(offset);
}

export async function listInvestigations(scope: CaseAccess, filters: Filter) {
  requireCasePermission(scope, caseView);
  return db.transaction(async (tx) => {
    const [summary] = await tx.select({ incidents: sql<number>`count(*)::int`,
      potentialExposure: sql<string>`coalesce(sum(${cases.potentialExposure}), 0)::numeric(24,2)`,
      preventedExposure: sql<string>`coalesce(sum(${cases.preventedExposure}), 0)::numeric(24,2)`,
      confirmedLoss: sql<string>`coalesce(sum(${confirmedLoss}), 0)::numeric(24,2)`, recovered: sql<string>`coalesce(sum(${recovered}), 0)::numeric(24,2)`,
      netConfirmedLoss: sql<string>`coalesce(sum(${confirmedLoss} - ${recovered}), 0)::numeric(24,2)`,
    }).from(cases).where(filteredCases(scope, filters));
    const rows = await caseReportRows(tx, scope, filters, pageSize + 1, (filters.page - 1) * pageSize);
    return { summary, rows: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function exportCaseReport(scope: CaseAccess, filters: Filter) {
  requireCasePermission(scope, caseView, "audit.export");
  return db.transaction(async (tx) => {
    const rows = await caseReportRows(tx, scope, filters, 10_001, 0);
    if (rows.length > 10_000) throw new BadRequestError("Narrow the report filters to export 10,000 cases or fewer.");
    await recordAuditInTx(tx, { businessId: scope.businessId, actorUserId: scope.actorId, locationId: filters.locationId ?? null,
      action: "loss_prevention.case.report_exported", entityType, metadata: { rows: rows.length } });
    return rows;
  });
}

export async function getInvestigationDetails(scope: CaseAccess, id: number) {
  const row = await getInvestigation(scope, id);
  const scopedRecords = and(eq(records.businessId, scope.businessId), eq(records.caseId, id));
  const scopedAmounts = and(eq(amounts.businessId, scope.businessId), eq(amounts.caseId, id));
  const [timeline, financials, audit] = await Promise.all([
    db.select().from(records).where(scopedRecords).orderBy(asc(records.id)),
    db.select({ id: amounts.id, kind: amounts.kind, amount: amounts.amount, effectiveDate: amounts.effectiveDate,
      originalAmountId: amounts.originalAmountId, actorUserId: amounts.actorUserId, createdAt: amounts.createdAt,
    }).from(amounts).where(scopedAmounts).orderBy(asc(amounts.id)),
    db.select({ id: auditLog.id, actorUserId: auditLog.actorUserId, action: auditLog.action, createdAt: auditLog.createdAt,
      metadata: auditLog.metadata }).from(auditLog).where(and(eq(auditLog.businessId, scope.businessId), eq(auditLog.entityType, entityType),
      eq(auditLog.entityId, id), sql`${auditLog.action} LIKE 'loss_prevention.case.%'`)).orderBy(asc(auditLog.id)),
  ]);
  const evidence = can(scope, caseEvidence);
  return { ...row, timeline, financials,
    audit: evidence ? audit : audit.filter((event) => !/\.(alert_linked|source_linked|evidence_)/.test(event.action)) };
}

export async function listCaseLinks(scope: CaseAccess, id: number) {
  requireCasePermission(scope, caseEvidence);
  const row = await getInvestigation(scope, id);
  const [alertRows, sourceRows] = await Promise.all([
    db.select({ alertId: caseAlerts.alertId, rule: lossPreventionRules.ruleKey, locationId: lossPreventionAlerts.locationId })
      .from(caseAlerts).innerJoin(lossPreventionAlerts, eq(lossPreventionAlerts.id, caseAlerts.alertId))
      .innerJoin(lossPreventionRules, eq(lossPreventionRules.id, caseAlerts.ruleId))
      .where(and(eq(caseAlerts.businessId, scope.businessId), eq(caseAlerts.caseId, id))).orderBy(caseAlerts.id),
    db.select().from(sources).where(and(eq(sources.businessId, scope.businessId), eq(sources.caseId, id))).orderBy(sources.id),
  ]);
  const allowedSources = [];
  for (const source of sourceRows) {
    try {
      const resolved = await resolveCaseSource(db, scope, row.locationId, source.sourceType, source.sourceId);
      allowedSources.push({ id: source.id, sourceType: source.sourceType, sourceId: source.sourceId, locationId: resolved.locationId, reference: resolved.reference ?? null,
        stockAdjustment: resolved.stockAdjustment === true, cashRecovery: resolved.cashRecovery === true, journal: can(scope, "finance.journal.view") ? resolved.journal : null });
    } catch (error) {
      if (!(error instanceof ForbiddenError || error instanceof NotFoundError)) throw error;
    }
  }
  return { sources: allowedSources, alerts: alertRows.filter((alert) => can(scope, describeRule(alert.rule).permission) &&
    (row.locationId === null || row.locationId === alert.locationId) && (scope.locationIds === null || (alert.locationId !== null && scope.locationIds.includes(alert.locationId)))) };
}

export async function viewCaseReceipt(scope: CaseAccess, id: number, linkId: number) {
  requireCasePermission(scope, caseEvidence, "sales.view");
  const row = await getInvestigation(scope, id);
  const [link] = await db.select({ sourceId: sources.sourceId }).from(sources).where(and(eq(sources.businessId, scope.businessId),
    eq(sources.caseId, id), eq(sources.id, linkId), eq(sources.sourceType, "sale")));
  if (!link) throw new NotFoundError("Linked receipt not found.");
  await resolveCaseSource(db, scope, row.locationId, "sale", link.sourceId);
  const receipt = await getSaleReceipt(scope.businessId, link.sourceId, row.locationId === null ? scope.locationIds : [row.locationId]);
  await db.transaction((tx) => caseAudit(tx, scope, row, "evidence_receipt_viewed", { linkId }));
  return receipt;
}

export async function recordCaseAmount(scope: CaseAccess, id: number, input: z.output<typeof caseFinancialAction>) {
  requireCasePermission(scope, caseManage, caseConfirm, caseEvidence);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    const { approvalToken, version, ...request } = input;
    const requestHash = sha256OfJson(request);
    const [prior] = await tx.select().from(amounts).where(and(eq(amounts.businessId, scope.businessId), eq(amounts.caseId, id), eq(amounts.idempotencyKey, input.idempotencyKey)));
    if (prior) {
      if (prior.requestHash !== requestHash) throw new ConflictError("This request key was used for different details.");
      return { id: prior.id, version: row.version };
    }
    assertVersion(row, version);
    if (row.status === "open" || (row.status === "closed" && input.kind === "confirmed_loss")) throw new ConflictError("Review the case before confirming a loss.");

    let data: Pick<typeof amounts.$inferInsert, "amount" | "sourceLinkId" | "sourceType" | "sourceId" | "journalEntryId" | "originalAmountId">;
    if (input.kind === "reversal") {
      const [original] = await tx.select().from(amounts).where(and(eq(amounts.businessId, scope.businessId), eq(amounts.caseId, id), eq(amounts.id, input.originalAmountId)));
      if (!original || original.kind === "reversal") throw new NotFoundError("Original case amount not found.");
      if (input.effectiveDate < original.effectiveDate) throw new BadRequestError("A reversal cannot precede the original amount.");
      const [previous] = await tx.select({ id: amounts.id }).from(amounts).where(and(eq(amounts.businessId, scope.businessId), eq(amounts.caseId, id), eq(amounts.originalAmountId, original.id)));
      if (previous) throw new ConflictError("This amount already has a recorded reversal.");
      if (original.sourceType && original.sourceId) await resolveCaseSource(tx, scope, row.locationId, original.sourceType, original.sourceId);
      data = { amount: original.amount, originalAmountId: original.id };
    } else {
      if (toPoisha(Number(input.amount)) <= 0) throw new BadRequestError("A positive amount is required.");
      const [link] = await tx.select().from(sources).where(and(eq(sources.businessId, scope.businessId), eq(sources.caseId, id), eq(sources.id, input.sourceLinkId)));
      if (!link) throw new NotFoundError("Case source not found.");
      const source = await resolveCaseSource(tx, scope, row.locationId, link.sourceType, link.sourceId);
      if (source.journal) requireCasePermission(scope, "finance.journal.view");
      if (source.active === false || source.journal?.status === "reversed") throw new ConflictError("The source is inactive or reversed.");
      if (input.effectiveDate < row.incidentDate) throw new BadRequestError("The amount date cannot precede the incident date.");
      if (source.amount === null || source.amount === undefined || Number(input.amount) > Number(source.amount)) throw new BadRequestError("The amount must be supported by the source record.");
      if (input.kind === "recovery") {
        if ((link.sourceType !== "sale_payment" && !source.cashRecovery) || source.journal?.status !== "posted") {
          throw new BadRequestError("Link a posted due collection or a posted manual cash receipt to record a recovery.");
        }
        if (link.sourceType === "sale_payment") {
          const [saleLink] = await tx.select({ id: sources.id }).from(sources).where(and(eq(sources.businessId, scope.businessId), eq(sources.caseId, id),
            eq(sources.sourceType, "sale"), eq(sources.sourceId, source.saleId ?? 0)));
          if (!saleLink) throw new BadRequestError("Link the original sale to record its recovery.");
        }
        const [totals] = await tx.select({ sufficient: sql<boolean>`(${confirmedLoss} - ${recovered}) >= ${input.amount}::numeric` }).from(cases)
          .where(and(eq(cases.businessId, scope.businessId), eq(cases.id, id)));
        if (!totals?.sufficient) throw new BadRequestError("Recovery exceeds the remaining confirmed loss.");
      } else {
        if (link.sourceType === "sale_payment" || source.directJournalId) throw new BadRequestError("A cash receipt can only support a recovery.");
        if (["inventory_shrinkage", "damage", "expiry"].includes(row.category)) {
          requireCasePermission(scope, "products.view_cost");
          if ((link.sourceType !== "stock_count" && !source.stockAdjustment) || toPoisha(Number(input.amount)) !== toPoisha(Number(source.amount))) {
            throw new BadRequestError("Use the recorded landed cost from a completed stock count or recorded stock removal.");
          }
        }
      }
      data = { amount: input.amount, sourceLinkId: link.id, sourceType: link.sourceType, sourceId: link.sourceId, journalEntryId: source.journal?.id ?? null };
    }

    const approval = await requireCaseDecisionApproval(tx, scope, row,
      { caseId: id, version, ...request }, approvalToken);
    const [amount] = await tx.insert(amounts).values({ ...data, businessId: scope.businessId, caseId: id, kind: input.kind, idempotencyKey: input.idempotencyKey,
      requestHash, approvalId: approval.id, actorUserId: scope.actorId, effectiveDate: input.effectiveDate }).onConflictDoNothing().returning({ id: amounts.id });
    if (!amount) throw new ConflictError("This source or journal entry already supports a recorded case amount.");
    const [note] = await tx.insert(records).values({ businessId: scope.businessId, caseId: id, kind: "decision", body: input.reason, actorUserId: scope.actorId }).returning({ id: records.id });
    const updated = await updateCase(tx, row);
    await caseAudit(tx, scope, row, input.kind, { amountId: amount.id, recordId: note?.id }, approval.id);
    return { id: amount.id, version: updated.version };
  });
}
