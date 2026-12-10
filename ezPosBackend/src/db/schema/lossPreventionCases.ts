import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, check, date, foreignKey, index, integer, numeric, pgTable, serial, text, timestamp, unique, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { businessMemberships } from "./businessMemberships.js";
import { journalEntries } from "./journalEntries.js";
import { locations } from "./locations.js";
import { lossPreventionAlerts } from "./lossPreventionAlerts.js";
import { managerApprovals } from "./managerApproval.js";
import { users } from "./users.js";
import { caseCategories, caseOutcomes, casePriorities, caseStatuses } from "../../modules/lossPrevention/investigation.policy.js";

const time = (name: string) => timestamp(name, { withTimezone: true });
const money = (name: string) => numeric(name, { precision: 14, scale: 2, mode: "string" });
const actor = (name: string) => integer(name).references(() => users.id);
const approval = () => integer("approval_id").references(() => managerApprovals.id);
const journal = () => integer("journal_entry_id");
const business = () => integer("business_id").notNull();
const caseId = () => integer("case_id").notNull();
const values = (entries: readonly string[]) => sql.join(entries.map((value) => sql.raw(`'${value}'`)), sql`, `);

export const caseSourceKinds = ["sale", "sale_payment", "refund", "supplier_invoice", "stock_count", "register_reconciliation", "inventory_movement", "receivable_write_off", "transaction_audit"] as const;
export const caseRecordKinds = ["note", "corrective_action", "corrective_action_completed", "decision"] as const;
export const caseAmountKinds = ["confirmed_loss", "recovery", "reversal"] as const;

export const lossPreventionCases = pgTable("loss_prevention_cases", {
  id: serial().primaryKey(), businessId: business().references(() => businesses.id), locationId: integer("location_id"),
  title: varchar({ length: 160 }).notNull(), description: text().notNull(), incidentDate: date("incident_date").notNull(),
  category: varchar({ length: 30, enum: caseCategories }).notNull(),
  priority: varchar({ length: 10, enum: casePriorities }).notNull().default("normal"),
  status: varchar({ length: 16, enum: caseStatuses }).notNull().default("open"),
  outcome: varchar({ length: 28, enum: caseOutcomes }), reviewerUserId: integer("reviewer_user_id"),
  potentialExposure: money("potential_exposure"), preventedExposure: money("prevented_exposure"),
  version: integer().notNull().default(1), createdBy: actor("created_by").notNull(),
  decidedBy: actor("decided_by"), decidedAt: time("decided_at"), approvalId: approval(),
  createdAt: time("created_at").notNull().defaultNow(), updatedAt: time("updated_at").notNull().defaultNow(), closedAt: time("closed_at"),
}, (t) => [
  unique("lp_cases_scope_uq").on(t.businessId, t.id),
  foreignKey({ name: "lp_cases_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "lp_cases_reviewer_fk", columns: [t.reviewerUserId, t.businessId], foreignColumns: [businessMemberships.userId, businessMemberships.businessId] }),
  index("lp_cases_incident_idx").on(t.businessId, t.incidentDate.desc(), t.id.desc()),
  index("lp_cases_location_idx").on(t.businessId, t.locationId, t.incidentDate.desc(), t.id.desc()),
  index("lp_cases_category_outcome_idx").on(t.businessId, t.category, t.outcome, t.incidentDate),
  index("lp_cases_reviewer_idx").on(t.businessId, t.reviewerUserId, t.status, t.updatedAt),
  check("lp_cases_enums_check", sql`${t.status} IN (${values(caseStatuses)}) AND ${t.priority} IN (${values(casePriorities)}) AND ${t.category} IN (${values(caseCategories)}) AND ${t.outcome} IN (${values(caseOutcomes)})`),
  check("lp_cases_amounts_check", sql`${t.version} > 0 AND ${t.potentialExposure} >= 0 AND ${t.preventedExposure} >= 0`),
  check("lp_cases_decision_check", sql`(${t.status} = 'closed') = (${t.outcome} IS NOT NULL AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL AND ${t.closedAt} IS NOT NULL) AND (${t.outcome} IS DISTINCT FROM 'confirmed_fraud' OR ${t.approvalId} IS NOT NULL)`),
]);

export const lossPreventionCaseAlerts = pgTable("loss_prevention_case_alerts", {
  id: serial().primaryKey(), businessId: business(), caseId: caseId(), ruleId: integer("rule_id").notNull(), alertId: integer("alert_id").notNull(),
  linkedBy: actor("linked_by").notNull(), linkedAt: time("linked_at").notNull().defaultNow(),
}, (t) => [
  unique("lp_case_alerts_incident_uq").on(t.businessId, t.alertId),
  foreignKey({ name: "lp_case_alerts_case_fk", columns: [t.businessId, t.caseId], foreignColumns: [lossPreventionCases.businessId, lossPreventionCases.id] }),
  foreignKey({ name: "lp_case_alerts_alert_fk", columns: [t.businessId, t.ruleId, t.alertId], foreignColumns: [lossPreventionAlerts.businessId, lossPreventionAlerts.ruleId, lossPreventionAlerts.id] }),
  index("lp_case_alerts_case_idx").on(t.businessId, t.caseId, t.id),
]);

export const lossPreventionCaseSources = pgTable("loss_prevention_case_sources", {
  id: serial().primaryKey(), businessId: business(), caseId: caseId(),
  sourceType: varchar("source_type", { length: 25, enum: caseSourceKinds }).notNull(), sourceId: integer("source_id").notNull(),
  journalEntryId: journal(), linkedBy: actor("linked_by").notNull(), linkedAt: time("linked_at").notNull().defaultNow(),
}, (t) => [
  unique("lp_case_sources_reference_uq").on(t.businessId, t.caseId, t.sourceType, t.sourceId),
  unique("lp_case_sources_scope_uq").on(t.businessId, t.caseId, t.id, t.sourceType, t.sourceId),
  foreignKey({ name: "lp_case_sources_case_fk", columns: [t.businessId, t.caseId], foreignColumns: [lossPreventionCases.businessId, lossPreventionCases.id] }),
  foreignKey({ name: "lp_case_sources_journal_fk", columns: [t.businessId, t.journalEntryId], foreignColumns: [journalEntries.businessId, journalEntries.id] }),
  index("lp_case_sources_reverse_idx").on(t.businessId, t.sourceType, t.sourceId),
  check("lp_case_sources_type_check", sql`${t.sourceType} IN (${values(caseSourceKinds)}) AND ${t.sourceId} > 0`),
]);

export const lossPreventionCaseEvidence = pgTable("loss_prevention_case_evidence", {
  id: serial().primaryKey(), businessId: business(), caseId: caseId(), objectKey: varchar("object_key", { length: 300 }).notNull(),
  fileName: varchar("file_name", { length: 255 }).notNull(), contentType: varchar("content_type", { length: 100 }).notNull(),
  bytes: bigint({ mode: "number" }).notNull(), objectVersion: varchar("object_version", { length: 255 }),
  etag: varchar({ length: 128 }),
  issuedBy: actor("issued_by").notNull(), issuedAt: time("issued_at").notNull().defaultNow(), expiresAt: time("expires_at").notNull(),
  registeredAt: time("registered_at"), withdrawnAt: time("withdrawn_at"), withdrawnBy: actor("withdrawn_by"),
}, (t) => [
  unique("lp_case_evidence_object_uq").on(t.objectKey),
  foreignKey({ name: "lp_case_evidence_case_fk", columns: [t.businessId, t.caseId], foreignColumns: [lossPreventionCases.businessId, lossPreventionCases.id] }),
  index("lp_case_evidence_case_idx").on(t.businessId, t.caseId, t.id),
  check("lp_case_evidence_lifecycle_check", sql`${t.bytes} > 0 AND ${t.expiresAt} > ${t.issuedAt} AND (${t.withdrawnAt} IS NULL) = (${t.withdrawnBy} IS NULL)`),
]);

export const lossPreventionCaseRecords = pgTable("loss_prevention_case_records", {
  id: serial().primaryKey(), businessId: business(), caseId: caseId(),
  kind: varchar({ length: 28, enum: caseRecordKinds }).notNull(), previousId: integer("previous_id"),
  body: text().notNull(), actorUserId: actor("actor_user_id").notNull(), createdAt: time("created_at").notNull().defaultNow(),
}, (t) => [
  unique("lp_case_records_scope_uq").on(t.businessId, t.caseId, t.id),
  unique("lp_case_records_previous_uq").on(t.businessId, t.caseId, t.previousId),
  foreignKey({ name: "lp_case_records_case_fk", columns: [t.businessId, t.caseId], foreignColumns: [lossPreventionCases.businessId, lossPreventionCases.id] }),
  foreignKey({ name: "lp_case_records_previous_fk", columns: [t.businessId, t.caseId, t.previousId], foreignColumns: [t.businessId, t.caseId, t.id] }),
  index("lp_case_records_timeline_idx").on(t.businessId, t.caseId, t.createdAt.desc(), t.id.desc()),
  check("lp_case_records_kind_check", sql`${t.kind} IN (${values(caseRecordKinds)})`),
]);

export const lossPreventionCaseAmounts = pgTable("loss_prevention_case_amounts", {
  id: serial().primaryKey(), businessId: business(), caseId: caseId(), kind: varchar({ length: 16, enum: caseAmountKinds }).notNull(),
  amount: money("amount").notNull(), effectiveDate: date("effective_date").notNull(),
  sourceLinkId: integer("source_link_id"), sourceType: varchar("source_type", { length: 25, enum: caseSourceKinds }), sourceId: integer("source_id"),
  journalEntryId: journal(), originalAmountId: integer("original_amount_id"),
  idempotencyKey: varchar("idempotency_key", { length: 80 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  actorUserId: actor("actor_user_id").notNull(), approvalId: approval().notNull(), createdAt: time("created_at").notNull().defaultNow(),
}, (t) => [
  unique("lp_case_amounts_scope_uq").on(t.businessId, t.caseId, t.id),
  unique("lp_case_amounts_request_uq").on(t.businessId, t.caseId, t.idempotencyKey),
  unique("lp_case_amounts_reversal_uq").on(t.businessId, t.caseId, t.originalAmountId),
  uniqueIndex("lp_case_amounts_source_uq").on(t.businessId, t.sourceType, t.sourceId).where(sql`${t.originalAmountId} IS NULL AND ${t.sourceId} IS NOT NULL`),
  uniqueIndex("lp_case_amounts_journal_uq").on(t.businessId, t.journalEntryId).where(sql`${t.journalEntryId} IS NOT NULL`),
  foreignKey({ name: "lp_case_amounts_case_fk", columns: [t.businessId, t.caseId], foreignColumns: [lossPreventionCases.businessId, lossPreventionCases.id] }),
  foreignKey({ name: "lp_case_amounts_source_fk", columns: [t.businessId, t.caseId, t.sourceLinkId, t.sourceType, t.sourceId], foreignColumns: [lossPreventionCaseSources.businessId, lossPreventionCaseSources.caseId, lossPreventionCaseSources.id, lossPreventionCaseSources.sourceType, lossPreventionCaseSources.sourceId] }),
  foreignKey({ name: "lp_case_amounts_original_fk", columns: [t.businessId, t.caseId, t.originalAmountId], foreignColumns: [t.businessId, t.caseId, t.id] as [AnyPgColumn, AnyPgColumn, AnyPgColumn] }),
  foreignKey({ name: "lp_case_amounts_journal_fk", columns: [t.businessId, t.journalEntryId], foreignColumns: [journalEntries.businessId, journalEntries.id] }),
  check("lp_case_amounts_kind_check", sql`${t.kind} IN (${values(caseAmountKinds)})`),
  check("lp_case_amounts_shape_check", sql`${t.amount} > 0 AND (${t.kind} = 'reversal') = (${t.originalAmountId} IS NOT NULL) AND num_nonnulls(${t.sourceLinkId}, ${t.sourceType}, ${t.sourceId}) IN (0, 3) AND (${t.kind} = 'reversal' OR ${t.sourceLinkId} IS NOT NULL)`),
]);
