import { sql } from "drizzle-orm";
import { boolean, check, date, foreignKey, index, integer, jsonb, numeric, pgTable, serial, timestamp, unique, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { locations } from "./locations.js";
import { purchases } from "./purchases.js";
import { suppliers } from "./suppliers.js";
import { users } from "./users.js";

export const supplierCreditLimits = pgTable("supplier_credit_limits", {
  supplierId: integer("supplier_id").primaryKey(),
  businessId: integer("business_id").notNull(),
  currency: varchar({ length: 3 }).notNull(),
  amount: numeric({ precision: 14, scale: 2, mode: "number" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "supplier_credit_limits_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  check("supplier_credit_limits_positive", sql`${t.amount} >= 0`),
]);

export const supplierRiskSettings = pgTable("supplier_risk_settings", {
  businessId: integer("business_id").primaryKey().references(() => businesses.id),
  enabled: boolean().notNull().default(false),
  concentrationPercent: integer("concentration_percent").notNull().default(50),
  creditWarningPercent: integer("credit_warning_percent").notNull().default(80),
  lastEvaluatedOn: date("last_evaluated_on"),
}, (t) => [
  check("supplier_risk_settings_percent_check", sql`${t.concentrationPercent} BETWEEN 1 AND 100 AND ${t.creditWarningPercent} BETWEEN 1 AND 100`),
]);

export type SupplierIssueLinks = { purchaseItemId?: number; receiptId?: number; variantId?: number; batchId?: number;
  serialId?: number; discrepancyId?: number; invoiceId?: number; warrantyClaimId?: number };

export const supplierIssues = pgTable("supplier_issues", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  locationId: integer("location_id").notNull(),
  purchaseId: integer("purchase_id"),
  links: jsonb().$type<SupplierIssueLinks>().notNull().default({}),
  category: varchar({ length: 30 }).notNull(),
  cause: varchar({ length: 16 }).notNull().default("undetermined"),
  title: varchar({ length: 150 }).notNull(),
  evidence: varchar({ length: 2000 }).notNull(),
  quantity: numeric({ precision: 12, scale: 3, mode: "number" }),
  estimatedExposure: numeric("estimated_exposure", { precision: 14, scale: 2, mode: "number" }),
  currency: varchar({ length: 3 }).notNull(),
  assignedUserId: integer("assigned_user_id").references(() => users.id),
  targetDate: date("target_date"),
  status: varchar({ length: 25 }).notNull().default("open"),
  resolution: varchar({ length: 25 }),
  resolutionRefType: varchar("resolution_ref_type", { length: 25 }),
  resolutionRefId: integer("resolution_ref_id"),
  recoveredAmount: numeric("recovered_amount", { precision: 14, scale: 2, mode: "number" }),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  requestId: uuid("request_id").notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  version: integer().notNull().default(1),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "supplier_issues_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_issues_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  foreignKey({ name: "supplier_issues_purchase_fk", columns: [t.purchaseId, t.businessId], foreignColumns: [purchases.id, purchases.businessId] }),
  unique("supplier_issues_business_id_uq").on(t.id, t.businessId),
  unique("supplier_issues_request_uq").on(t.businessId, t.requestId),
  uniqueIndex("supplier_issues_recovery_ref_uq").on(t.businessId, t.resolutionRefType, t.resolutionRefId)
    .where(sql`${t.recoveredAmount} IS NOT NULL`),
  index("supplier_issues_scope_idx").on(t.businessId, t.locationId, t.supplierId, t.id.desc()),
  check("supplier_issues_status_check", sql`${t.status} IN ('open','reported','awaiting_response','in_review','replacement_agreed','credit_agreed','resolved','closed_without_resolution')`),
  check("supplier_issues_cause_check", sql`${t.cause} IN ('undetermined','supplier','internal','shared','external')`),
  check("supplier_issues_amount_check", sql`${t.quantity} > 0 AND ${t.estimatedExposure} >= 0 AND ${t.recoveredAmount} >= 0`),
]);

export const supplierIssueEvents = pgTable("supplier_issue_events", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  issueId: integer("issue_id").notNull(),
  version: integer().notNull(),
  status: varchar({ length: 25 }).notNull(),
  cause: varchar({ length: 16 }).notNull().default("undetermined"),
  note: varchar({ length: 2000 }).notNull(),
  assignedUserId: integer("assigned_user_id").references(() => users.id),
  targetDate: date("target_date"),
  actorId: integer("actor_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "supplier_issue_events_issue_fk", columns: [t.issueId, t.businessId], foreignColumns: [supplierIssues.id, supplierIssues.businessId] }),
  unique("supplier_issue_events_version_uq").on(t.businessId, t.issueId, t.version),
  check("supplier_issue_events_cause_check", sql`${t.cause} IN ('undetermined','supplier','internal','shared','external')`),
]);
