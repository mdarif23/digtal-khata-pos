import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, serial, smallint, timestamp, unique, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { auditLog } from "./auditLog.js";
import { businessMemberships } from "./businessMemberships.js";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { users } from "./users.js";
import type { RuleId, StoredRuleSettings } from "../../modules/lossPrevention/rules.js";
import type { FindingEvidence } from "../../modules/lossPrevention/preview.service.js";

export const alertStatuses = ["new", "acknowledged", "under_review", "escalated", "resolved", "dismissed", "false_positive"] as const;
export type AlertStatus = (typeof alertStatuses)[number];
export const openAlertStatuses = ["new", "acknowledged", "under_review", "escalated"] as const satisfies readonly AlertStatus[];
export type RuleSnapshot = StoredRuleSettings & {
  definitionVersion: number; title: string; category: string; unit: "BDT" | "units" | "percent"; review: string; limitation: string;
};

export const lossPreventionRules = pgTable("loss_prevention_rules", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  locationId: integer("location_id"),
  ruleKey: varchar("rule_key", { length: 40 }).$type<RuleId>().notNull(),
  enabled: boolean().notNull().default(false),
  settings: jsonb().$type<StoredRuleSettings>().notNull(),
  revision: integer().notNull().default(1),
  effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedBy: integer("updated_by").notNull().references(() => users.id),
}, (t) => [
  unique("loss_prevention_rules_scoped_uq").on(t.businessId, t.id),
  uniqueIndex("loss_prevention_rules_scope_uq").on(t.businessId, t.ruleKey, sql`coalesce(${t.locationId}, 0)`),
  index("loss_prevention_rules_enabled_idx").on(t.businessId, t.ruleKey).where(sql`${t.enabled}`),
  check("loss_prevention_rules_revision_check", sql`${t.revision} >= 1`),
  foreignKey({ name: "loss_prevention_rules_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
]);

export const lossPreventionAlerts = pgTable("loss_prevention_alerts", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  ruleId: integer("rule_id").notNull(),
  locationId: integer("location_id"),
  fingerprint: varchar({ length: 64 }).notNull(),
  ruleRevision: integer("rule_revision").notNull(),
  ruleSnapshot: jsonb("rule_snapshot").$type<RuleSnapshot>().notNull(),
  severity: smallint().notNull(),
  status: varchar({ length: 20 }).$type<AlertStatus>().notNull().default("new"),
  reviewerUserId: integer("reviewer_user_id"),
  version: integer().notNull().default(1),
  occurrenceCount: integer("occurrence_count").notNull().default(1),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
}, (t) => [
  unique("loss_prevention_alerts_scoped_uq").on(t.businessId, t.ruleId, t.id),
  uniqueIndex("loss_prevention_alerts_open_uq").on(t.businessId, t.ruleId, t.fingerprint)
    .where(sql`${t.status} in ('new','acknowledged','under_review','escalated')`),
  index("loss_prevention_alerts_fingerprint_idx").on(t.businessId, t.ruleId, t.fingerprint, t.lastSeenAt.desc()),
  index("loss_prevention_alerts_queue_idx").on(t.businessId, t.status, t.severity.desc(), t.lastSeenAt.desc(), t.id.desc()),
  index("loss_prevention_alerts_location_queue_idx").on(t.businessId, t.locationId, t.status, t.severity.desc(), t.lastSeenAt.desc(), t.id.desc()),
  check("loss_prevention_alerts_status_check", sql`${t.status} in ('new','acknowledged','under_review','escalated','resolved','dismissed','false_positive')`),
  check("loss_prevention_alerts_severity_check", sql`${t.severity} between 0 and 4`),
  check("loss_prevention_alerts_rule_revision_check", sql`${t.ruleRevision} >= 1`),
  check("loss_prevention_alerts_version_check", sql`${t.version} >= 1`),
  check("loss_prevention_alerts_occurrence_count_check", sql`${t.occurrenceCount} >= 1`),
  check("loss_prevention_alerts_seen_check", sql`${t.lastSeenAt} >= ${t.firstSeenAt}`),
  foreignKey({ name: "loss_prevention_alerts_rule_fk", columns: [t.businessId, t.ruleId], foreignColumns: [lossPreventionRules.businessId, lossPreventionRules.id] }),
  foreignKey({ name: "loss_prevention_alerts_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "loss_prevention_alerts_reviewer_fk", columns: [t.reviewerUserId, t.businessId], foreignColumns: [businessMemberships.userId, businessMemberships.businessId] }),
]);

export const lossPreventionAlertOccurrences = pgTable("loss_prevention_alert_occurrences", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  ruleId: integer("rule_id").notNull(),
  alertId: integer("alert_id").notNull(),
  auditEventId: integer("audit_event_id"),
  sourceKey: varchar("source_key", { length: 120 }).notNull(),
  evidence: jsonb().$type<FindingEvidence>().notNull(),
  detectedAt: timestamp("detected_at", { withTimezone: true }).notNull(),
}, (t) => [
  unique("loss_prevention_alert_occurrences_source_uq").on(t.businessId, t.ruleId, t.sourceKey),
  index("loss_prevention_alert_occurrences_alert_idx").on(t.businessId, t.ruleId, t.alertId, t.id.desc()),
  foreignKey({ name: "loss_prevention_alert_occurrences_alert_fk", columns: [t.businessId, t.ruleId, t.alertId],
    foreignColumns: [lossPreventionAlerts.businessId, lossPreventionAlerts.ruleId, lossPreventionAlerts.id] }),
  foreignKey({ name: "loss_prevention_alert_occurrences_audit_fk", columns: [t.auditEventId, t.businessId], foreignColumns: [auditLog.id, auditLog.businessId] }),
]);
