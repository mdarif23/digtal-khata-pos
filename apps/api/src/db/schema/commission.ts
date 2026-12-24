import { sql } from "drizzle-orm";
import {
  uniqueIndex,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { payrollRecords } from "./payrollFinance.js";
import { users } from "./users.js";
import { journalEntries } from "./journalEntries.js";
import { sales } from "./sales.js";

/**
 * Sales team & BI (Phase 5 — master prompt Feature 13). Commission is a
 * LEDGER: per-sale entries with a forward-only lifecycle; refunds write
 * NEGATIVE reversed entries instead of deleting history. Unpaid commission
 * is never booked as an expense (payment posting is manual for v1).
 */

export interface CommissionPolicy {
  planSlot?: number | undefined;
  variantId?: number | undefined;
  brandId?: number | undefined;
  customerGroupId?: number | undefined;
  memberUserIds?: number[] | undefined;
  clearanceActionId?: number | undefined;
  customerOutcome?: "first_verified_purchase" | "repeat_purchase" | "reactivation" | "qualified_referral" | undefined;
  inactivityDays?: number | undefined;
  locationId?: number | undefined;
  channel?: string | undefined;
  startsOn?: string | undefined;
  endsOn?: string | undefined;
  minRevenue?: number | undefined;
  minMarginPercent?: number | undefined;
  maxAmount?: number | undefined;
  monthlyLimit?: number | undefined;
  paidAtCheckout?: boolean | undefined;
  deferUntilPaid?: boolean | undefined;
  deferUntilDelivered?: boolean | undefined;
  includeFulfillmentCosts?: boolean | undefined;
  earnByInstallment?: boolean | undefined;
  priority?: number | undefined;
  stack?: boolean | undefined;
  source?: "sale" | "due_collection" | undefined;
}

export interface CommissionLineBasis {
  saleItemId: number;
  quantity: number;
  revenue: string;
  cost: string | null;
  directCost?: string | null;
  shareBps?: number;
}

export interface CommissionEvidence {
  membershipId: number;
  shareBps: number;
  lines: CommissionLineBasis[];
  requiresInvoicePayment?: boolean;
  requiresDelivery?: boolean;
  earningMonth?: string;
  crmFirstCustomerId?: number;
  referralAcquisitionId?: number;
  referralEligibleOn?: string;
  installmentBasis?: boolean;
  fulfillmentCostBasis?: boolean;
  fulfillmentCostConfirmed?: boolean;
  calculationLimits?: Pick<CommissionPolicy, "minRevenue" | "minMarginPercent" | "maxAmount">;
  precedingShareBps?: number;
}

export const commissionEntryStatusEnum = pgEnum("commission_entry_status", [
  "calculated",
  "pending",
  "approved",
  "payable",
  "paid",
  "reversed",
]);

export const commissionPlans = pgTable("commission_plans", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  name: varchar({ length: 120 }).notNull(),
}, (t) => [unique().on(t.id, t.businessId), unique().on(t.businessId, t.name)]);

export type CommissionPlanRule = { slot: number; name: string; calcMethod: string; rate: number; categoryId: number | null;
  productId: number | null; policy: CommissionPolicy };
export type CommissionPlanConfiguration = { rules: CommissionPlanRule[]; memberUserIds: number[]; teamId: number | null; operation: "active" | "paused" | "archived" };
export const commissionPlanVersions = pgTable("commission_plan_versions", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  planId: integer("plan_id").notNull(),
  state: varchar({ length: 16 }).$type<"draft" | "in_review" | "published">().notNull().default("draft"),
  effectiveOn: date("effective_on").notNull(),
  authoredBy: integer("authored_by").notNull().references(() => users.id),
  publishedBy: integer("published_by").references(() => users.id),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  configuration: jsonb().$type<CommissionPlanConfiguration>().notNull(),
  ruleIds: jsonb("rule_ids").$type<number[]>().notNull().default([]),
}, (t) => [foreignKey({ columns: [t.planId,t.businessId], foreignColumns: [commissionPlans.id,commissionPlans.businessId] }),
  uniqueIndex("commission_plan_open_version_uq").on(t.planId).where(sql`${t.state}<>'published'`),
  index("commission_plan_versions_business_idx").on(t.businessId,t.planId,t.id)]);

export const commissionRules = pgTable(
  "commission_rules",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 120 }).notNull(),
    planId: integer("plan_id"),
    /** percentage_of_sales | fixed_per_sale | percentage_of_profit */
    calcMethod: varchar("calc_method", { length: 30 }).notNull(),
    /** percent (0-100) or flat amount depending on method. */
    rate: numeric("rate", { precision: 14, scale: 4, mode: "number" }).notNull(),
    /** NULL = whole business; category/product narrow eligibility. */
    categoryId: integer("category_id"),
    productId: integer("product_id"),
    /** NULL = every salesperson. */
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    isActive: boolean("is_active").notNull().default(true),
    previousRuleId: integer("previous_rule_id"),
    familyId: integer("family_id"),
    reviewState: varchar("review_state", { length: 20 }).$type<"draft" | "in_review" | "published" | "archived">().notNull().default("published"),
    effectiveOn: date("effective_on"),
    authoredBy: integer("authored_by").references(() => users.id, { onDelete: "set null" }),
    policy: jsonb("policy").$type<CommissionPolicy>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.planId,t.businessId], foreignColumns: [commissionPlans.id,commissionPlans.businessId] }),
    uniqueIndex("commission_rule_successor_uq").on(t.previousRuleId).where(sql`${t.previousRuleId} IS NOT NULL`),
    index("commission_rules_business_idx").on(t.businessId, t.isActive),
    check(
      "commission_rules_method_check",
      sql`${t.calcMethod} IN ('percentage_of_sales', 'fixed_per_sale', 'percentage_of_profit', 'fixed_per_unit', 'percentage_of_contribution')`,
    ),
    check("commission_rules_rate_check", sql`${t.rate} >= 0`),
    check("commission_rules_review_state_ck", sql`${t.reviewState} IN ('draft', 'in_review', 'published', 'archived')`),
    index("commission_rules_family_idx").on(t.businessId, t.familyId, t.effectiveOn),
  ],
);

export const commissionEntries = pgTable(
  "commission_entries",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    saleId: integer("sale_id").notNull(),
    salespersonUserId: integer("salesperson_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    ruleId: integer("rule_id").notNull(),
    ruleNameSnapshot: varchar("rule_name_snapshot", { length: 120 }).notNull(),
    calcMethod: varchar("calc_method", { length: 30 }).notNull(),
    rate: numeric("rate", { precision: 14, scale: 4, mode: "number" }).notNull(),
    /** The eligible amount the rate applied to (snapshot). */
    baseAmount: numeric("base_amount", {
      precision: 14,
      scale: 2,
      mode: "number",
    }).notNull(),
    /** Signed: positive = earned, negative = reversal. */
    amount: numeric("amount", { precision: 14, scale: 2, mode: "number" }).notNull(),
    status: commissionEntryStatusEnum("status").notNull().default("pending"),
    evidence: jsonb("evidence").$type<CommissionEvidence>(),
    originalEntryId: integer("original_entry_id"),
    correctionOfEntryId: integer("correction_of_entry_id"),
    recognizedAmount: numeric("recognized_amount", { precision: 14, scale: 2 }),
    legacyJournalId: integer("legacy_journal_id").references(() => journalEntries.id),
    dueOn: date("due_on"),
    liabilityReduction: numeric("liability_reduction", { precision: 14, scale: 2 }),
    adjustmentKey: varchar("adjustment_key", { length: 80 }),
    eventKey: varchar("event_key", { length: 100 }),
    /** Refund linkage for reversed entries. */
    refundId: integer("refund_id"),
    reason: text("reason"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("commission_entries_sale_user_rule_uq")
      .on(t.businessId, t.saleId, t.salespersonUserId, t.ruleId)
      .where(sql`${t.refundId} IS NULL AND ${t.status} <> 'reversed' AND ${t.eventKey} IS NULL`),
    uniqueIndex("commission_entries_event_key_uq").on(t.businessId, t.eventKey)
      .where(sql`${t.eventKey} IS NOT NULL`),
    uniqueIndex("commission_entries_reversal_uq")
      .on(t.businessId, t.saleId, t.salespersonUserId, t.ruleId, t.refundId)
      .where(sql`${t.refundId} IS NOT NULL AND ${t.originalEntryId} IS NULL`),
    index("commission_entries_business_user_idx").on(
      t.businessId,
      t.salespersonUserId,
      t.status,
    ),
    index("commission_entries_sale_idx").on(t.saleId),
    uniqueIndex("commission_entries_legacy_journal_uq").on(t.businessId, t.legacyJournalId).where(sql`${t.legacyJournalId} IS NOT NULL`),
    index("commission_entries_original_idx").on(t.businessId, t.originalEntryId)
      .where(sql`${t.originalEntryId} IS NOT NULL`),
    index("commission_entries_correction_idx").on(t.businessId, t.correctionOfEntryId)
      .where(sql`${t.correctionOfEntryId} IS NOT NULL`),
    uniqueIndex("commission_entries_adjustment_key_uq").on(t.businessId, t.originalEntryId, t.adjustmentKey)
      .where(sql`${t.adjustmentKey} IS NOT NULL`),
    check(
      "commission_entries_method_check",
      sql`${t.calcMethod} IN ('percentage_of_sales', 'fixed_per_sale', 'percentage_of_profit', 'fixed_per_unit', 'percentage_of_contribution')`,
    ),
  ],
);

export const commissionSettlements = pgTable("commission_settlements", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  entryId: integer("entry_id").notNull().references(() => commissionEntries.id),
  clientKey: uuid("client_key").notNull(),
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  method: varchar("method", { length: 20 }).notNull(),
  paymentAccountId: integer("payment_account_id"),
  reference: varchar("reference", { length: 120 }).notNull(),
  paidBy: integer("paid_by").notNull().references(() => users.id),
  settledOn: date("settled_on"),
  reversedAt: timestamp("reversed_at", { withTimezone: true }),
  reversalReason: text("reversal_reason"),
  reversalExpenseCredit: numeric("reversal_expense_credit", { precision: 14, scale: 2 }),
  recoveredAmount: numeric("recovered_amount", { precision: 14, scale: 2 }).notNull().default("0"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("commission_settlements_request_uq").on(t.businessId, t.clientKey),
  index("commission_settlements_entry_idx").on(t.businessId, t.entryId),
  check("commission_settlements_amount_check", sql`${t.amount} > 0`),
  check("commission_settlements_recovered_check", sql`${t.recoveredAmount} >= 0 AND ${t.recoveredAmount} <= ${t.amount}`),
]);

export const commissionRecoveryReceipts = pgTable("commission_recovery_receipts", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  settlementId: integer("settlement_id").notNull().references(() => commissionSettlements.id),
  clientKey: uuid("client_key").notNull(),
  amount: numeric({ precision: 14, scale: 2 }).notNull(),
  reference: varchar({ length: 120 }).notNull(),
  reason: text().notNull(),
  recordedBy: integer("recorded_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique().on(t.businessId, t.clientKey), unique().on(t.businessId, t.settlementId, t.reference), check("commission_recovery_receipts_amount_check", sql`${t.amount} > 0`)]);

export const commissionFulfillmentCosts = pgTable("commission_fulfillment_costs", {
  businessId: integer("business_id").notNull(),
  saleId: integer("sale_id").notNull(),
  deliveryAmount: numeric("delivery_amount", { precision: 14, scale: 2 }),
  packagingAmount: numeric("packaging_amount", { precision: 14, scale: 2 }).notNull(),
  reference: varchar({ length: 160 }).notNull(),
  recordedBy: integer("recorded_by").notNull().references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.businessId, t.saleId] }),
  foreignKey({ columns: [t.saleId, t.businessId], foreignColumns: [sales.id, sales.businessId] }),
  check("commission_fulfillment_costs_delivery_amount_check", sql`${t.deliveryAmount} >= 0`),
  check("commission_fulfillment_costs_packaging_amount_check", sql`${t.packagingAmount} >= 0`),
]);

export const commissionActionBatches = pgTable("commission_action_batches", {
  businessId: integer("business_id").notNull().references(() => businesses.id),
  clientKey: uuid("client_key").notNull(),
  requestHash: text("request_hash").notNull(),
  resultIds: jsonb("result_ids").$type<number[]>().notNull(),
}, (t) => [unique("commission_action_batches_key_uq").on(t.businessId, t.clientKey)]);

export type CommissionDisputeState = "submitted" | "under_review" | "information_required" | "approved" | "rejected" | "resolved";
export type CommissionDisputeEvent = { state: CommissionDisputeState; author: "employee" | "reviewer"; note: string; at: string };

export const commissionDisputes = pgTable("commission_disputes", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  entryId: integer("entry_id").references(() => commissionEntries.id),
  saleId: integer("sale_id").notNull(),
  userId: integer("user_id").notNull().references(() => users.id),
  description: text("description").notNull(),
  state: varchar({ length: 24 }).$type<CommissionDisputeState>().notNull().default("submitted"),
  reviewerUserId: integer("reviewer_user_id").references(() => users.id),
  reasonCode: varchar("reason_code", { length: 32 }),
  supportingInformation: text("supporting_information"),
  reviewHistory: jsonb("review_history").$type<CommissionDisputeEvent[]>().notNull().default([]),
  adjustmentEntryId: integer("adjustment_entry_id"),
  resolution: text("resolution"),
  resolvedBy: integer("resolved_by").references(() => users.id),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("commission_disputes_open_entry_uq").on(t.businessId, t.entryId).where(sql`${t.resolvedAt} IS NULL`),
  uniqueIndex("commission_disputes_open_missing_uq").on(t.businessId,t.saleId,t.userId).where(sql`${t.entryId} IS NULL AND ${t.resolvedAt} IS NULL`),
  foreignKey({ columns: [t.saleId,t.businessId], foreignColumns: [sales.id,sales.businessId] }),
  foreignKey({ columns: [t.adjustmentEntryId,t.businessId], foreignColumns: [commissionEntries.id,commissionEntries.businessId] }),
]);

export const commissionPayrollAllocations = pgTable("commission_payroll_allocations", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  entryId: integer("entry_id").notNull(),
  payrollRecordId: integer("payroll_record_id").notNull(),
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  releasedAt: timestamp("released_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ columns: [t.entryId, t.businessId], foreignColumns: [commissionEntries.id, commissionEntries.businessId],
    name: "commission_payroll_entry_business_fk" }),
  foreignKey({ columns: [t.payrollRecordId, t.businessId], foreignColumns: [payrollRecords.id, payrollRecords.businessId],
    name: "commission_payroll_record_business_fk" }),
  uniqueIndex("commission_payroll_open_entry_uq").on(t.businessId, t.entryId).where(sql`${t.releasedAt} IS NULL`),
  index("commission_payroll_record_idx").on(t.businessId, t.payrollRecordId),
  check("commission_payroll_amount_ck", sql`${t.amount} > 0`),
]);

export const commissionPeriodReviews = pgTable("commission_period_reviews", {
  businessId: integer("business_id").notNull().references(() => businesses.id),
  startOn: date("start_on").notNull(),
  endOn: date("end_on").notNull(),
  evidenceHash: text("evidence_hash").notNull(),
  requestedBy: integer("requested_by").notNull().references(() => users.id),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  approvedBy: integer("approved_by").references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.businessId,t.startOn,t.endOn] })]);

export const commissionPeriods = pgTable("commission_periods", {
  businessId: integer("business_id").notNull().references(() => businesses.id),
  startOn: date("start_on").notNull(),
  endOn: date("end_on"),
  closedAt: timestamp("closed_at", { withTimezone: true }).notNull().defaultNow(),
  closedBy: integer("closed_by").notNull().references(() => users.id),
}, (t) => [unique("commission_periods_business_month_uq").on(t.businessId, t.startOn),
  check("commission_period_ranges_ck", sql`${t.endOn} >= ${t.startOn}`)]);

export const commissionPeriodStatementRows = pgTable("commission_period_statement_rows", {
  businessId: integer("business_id").notNull(),
  startOn: date("start_on").notNull(),
  entryId: integer("entry_id").notNull(),
  snapshot: jsonb().$type<Record<string, unknown>>().notNull(),
}, (t) => [primaryKey({ columns: [t.businessId, t.startOn, t.entryId] }),
  foreignKey({ columns: [t.businessId, t.startOn], foreignColumns: [commissionPeriods.businessId, commissionPeriods.startOn] }),
  foreignKey({ columns: [t.entryId, t.businessId], foreignColumns: [commissionEntries.id, commissionEntries.businessId] })]);

export const commissionPeriodBalances = pgTable("commission_period_balances", {
  businessId: integer("business_id").notNull(), startOn: date("start_on").notNull(),
  userId: integer("user_id").notNull().references(() => users.id),
  opening: numeric({ precision: 16, scale: 2 }).notNull(), closing: numeric({ precision: 16, scale: 2 }).notNull(),
  businessName: varchar("business_name", { length: 100 }).notNull(), salesperson: varchar({ length: 120 }).notNull(),
  currency: varchar({ length: 3 }).notNull(),
}, (t) => [primaryKey({ columns: [t.businessId, t.startOn, t.userId] }),
  foreignKey({ columns: [t.businessId, t.startOn], foreignColumns: [commissionPeriods.businessId, commissionPeriods.startOn] })]);

export const commissionReviewHolds = pgTable("commission_review_holds", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  entryId: integer("entry_id").notNull(),
  openedBy: integer("opened_by").notNull().references(() => users.id),
  reason: text().notNull(),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedBy: integer("resolved_by").references(() => users.id),
  resolution: text(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
}, (t) => [foreignKey({ columns: [t.entryId, t.businessId], foreignColumns: [commissionEntries.id, commissionEntries.businessId] }),
  uniqueIndex("commission_review_holds_open_uq").on(t.businessId, t.entryId).where(sql`${t.resolvedAt} IS NULL`),
  check("commission_review_holds_check", sql`(${t.resolvedAt} IS NULL AND ${t.resolvedBy} IS NULL AND ${t.resolution} IS NULL)
    OR (${t.resolvedAt} IS NOT NULL AND ${t.resolvedBy} IS NOT NULL AND ${t.resolution} IS NOT NULL)`)]);

export type ScorecardMetric = "revenue" | "margin" | "targets" | "salesQuality";
export type ScorecardEmployee = { userId: number; name: string; transactions: number; sufficientSample: boolean;
  score: number | null; availableWeight: number; metrics: { key: ScorecardMetric; weight: number; score: number | null }[] };
export const commissionScorecardPolicies = pgTable("commission_scorecard_policies", {
  id: serial().primaryKey(), businessId: integer("business_id").notNull().references(() => businesses.id),
  name: varchar({ length: 120 }).notNull(), jobTitle: varchar("job_title", { length: 120 }),
  weights: jsonb().$type<Record<ScorecardMetric, number>>().notNull(), minimumTransactions: integer("minimum_transactions").notNull(),
  revenueBenchmark: numeric("revenue_benchmark", { precision: 14, scale: 2, mode: "number" }).notNull(),
  marginBenchmark: numeric("margin_benchmark", { precision: 7, scale: 4, mode: "number" }).notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique().on(t.id, t.businessId), check("commission_scorecard_policies_minimum_transactions_check", sql`${t.minimumTransactions}>0`),
  check("commission_scorecard_policies_revenue_benchmark_check", sql`${t.revenueBenchmark}>0`),
  check("commission_scorecard_policies_margin_benchmark_check", sql`${t.marginBenchmark}>0 AND ${t.marginBenchmark}<=100`)]);

export const commissionScorecardSnapshots = pgTable("commission_scorecard_snapshots", {
  id: serial().primaryKey(), businessId: integer("business_id").notNull(), policyId: integer("policy_id").notNull(),
  startOn: date("start_on").notNull(), endOn: date("end_on").notNull(), results: jsonb().$type<ScorecardEmployee[]>().notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [foreignKey({ columns: [t.policyId, t.businessId], foreignColumns: [commissionScorecardPolicies.id, commissionScorecardPolicies.businessId] }),
  unique().on(t.businessId, t.policyId, t.startOn, t.endOn), check("commission_scorecard_snapshots_end_on_check", sql`${t.endOn}>=${t.startOn}`)]);

export interface IncentiveTier { threshold: number; rate: number }
export type CommissionTeamMember = { userId: number; weight: number };
export const commissionTeams = pgTable("commission_teams", {
  id: serial().primaryKey(), businessId: integer("business_id").notNull().references(() => businesses.id),
  name: varchar({ length: 120 }).notNull(),
}, (t) => [unique().on(t.id, t.businessId), unique().on(t.businessId, t.name)]);

export const commissionTeamRosters = pgTable("commission_team_rosters", {
  teamId: integer("team_id").notNull(), businessId: integer("business_id").notNull(), effectiveOn: date("effective_on").notNull(),
  members: jsonb().$type<CommissionTeamMember[]>().notNull(),
}, (t) => [primaryKey({ columns: [t.teamId, t.effectiveOn] }),
  foreignKey({ columns: [t.teamId, t.businessId], foreignColumns: [commissionTeams.id, commissionTeams.businessId] })]);

export type IncentiveMetric = "revenue" | "gross_profit" | "quantity" | "transactions" | "collections";
export type SalesTargetMetric = IncentiveMetric | "average_order_value" | "customer_acquisition" | "customer_retention";
export type SalesTargetScope = { memberUserIds?: number[] | undefined; branchWide?: boolean | undefined; locationId?: number | undefined;
  productId?: number | undefined; categoryId?: number | undefined; brandId?: number | undefined };

export const commissionIncentives = pgTable("commission_incentives", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  name: varchar("name", { length: 120 }).notNull(),
  startOn: date("start_on").notNull(),
  endOn: date("end_on").notNull(),
  memberUserIds: jsonb("member_user_ids").$type<number[]>().notNull(),
  teamId: integer("team_id"),
  distribution: varchar({ length: 20 }).$type<"contribution" | "roster_days" | "weighted_days">().notNull().default("contribution"),
  recipientUserId: integer("recipient_user_id").references(() => users.id),
  target: numeric("target", { precision: 14, scale: 2, mode: "number" }).notNull(),
  bonus: numeric("bonus", { precision: 14, scale: 2, mode: "number" }).notNull(),
  tierMode: varchar("tier_mode", { length: 20 }).$type<"progressive" | "all_units">().notNull(),
  tiers: jsonb("tiers").$type<IncentiveTier[]>().notNull(),
  metric: varchar("metric", { length: 20 }).$type<IncentiveMetric>().notNull().default("revenue"),
  reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
}, (t) => [index("commission_incentives_business_period_idx").on(t.businessId, t.endOn),
  foreignKey({ columns: [t.teamId, t.businessId], foreignColumns: [commissionTeams.id, commissionTeams.businessId] })]);

export const salesTargets = pgTable(
  "sales_targets",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    periodType: varchar("period_type", { length: 10 }).notNull(),
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    metric: varchar({ length: 24 }).$type<SalesTargetMetric>().notNull().default("revenue"),
    targetScope: jsonb("target_scope").$type<SalesTargetScope>().notNull().default({}),
    targetAmount: numeric("target_amount", {
      precision: 14,
      scale: 2,
      mode: "number",
    }).notNull(),
    createdBy: integer("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique("sales_targets_scope_period_uq").on(
      t.businessId,
      t.userId,
      t.periodStart,
      t.periodEnd,
      t.metric,
      t.targetScope,
    ),
    index("sales_targets_business_idx").on(t.businessId, t.periodEnd),
    check(
      "sales_targets_period_check",
      sql`${t.periodType} IN ('daily','weekly','monthly','quarterly','yearly','custom') AND ${t.targetAmount} >= 0`,
    ),
    check("sales_targets_range_check", sql`${t.periodEnd} >= ${t.periodStart}`),
    check("sales_targets_metric_ck", sql`${t.metric} IN ('revenue','gross_profit','quantity','transactions','average_order_value','collections','customer_acquisition','customer_retention')`),
  ],
);
