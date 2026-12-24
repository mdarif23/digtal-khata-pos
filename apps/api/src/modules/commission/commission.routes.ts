import express, { type Request, type Response, type RequestHandler } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { commissionEntries, commissionPeriods } from "../../db/schema/commission.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { businesses } from "../../db/schema/businesses.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { lossPreventionAlerts, lossPreventionAlertOccurrences, lossPreventionRules, openAlertStatuses } from "../../db/schema/lossPreventionAlerts.js";
import { sales } from "../../db/schema/sales.js";
import { users } from "../../db/schema/users.js";
import { saleChannelEnum } from "../../db/schema/commerceEnums.js";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { requireFeature } from "../../middleware/entitlements.js";
import { assertLocationInScope, getAssignedLocationScope, getLocationId, requireLocationAccess, resolveOptionalLocationParam } from "../../middleware/location.js";
import { hasPermission, requirePermission } from "../../middleware/permissions.js";
import { recordAuditInTx } from "../../services/audit.js";
import { todayForBusiness, getBusinessTimezone } from "../../services/ledger.js";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { getCommissionAttributionMode, listEligibleSalespeople } from "./commission.attribution.js";
import { createIncentive, listIncentives, reconcileIncentive, previewIncentive, incentiveSchema } from "./commission.incentives.js";
import { createCommissionTeam, listCommissionRosters, listCommissionTeams, rosterSchema, scheduleCommissionRoster, teamSchema } from "./commission.teams.js";
import { getCommissionDashboard, getCommissionEmployeeProfile, getPersonalCommissionPolicies } from "./commission.reporting.js";
import { alertSettingsSchema, evaluateCommissionAlerts, readCommissionAlertSettings, saveCommissionAlertSettings } from "./commission.alerts.js";
import { disputeResponseSchema, disputeReviewSchema, listDisputes, missingEarningSchema, openDispute, openDisputeSchema,
  openMissingEarningDispute, updateDisputeReview,
  updateCommissionReviewHold } from "./commission.disputes.js";
import { listCommissionSettlements, reconcileLegacyCommission, recordCommissionRecovery, reverseCommissionSettlement, settleCommission } from "./commission.finance.js";
import { approveCommissionBatch, settleCommissionBatch } from "./commission.batches.js";
import { simulateHistoricalCommissionRate, simulateProposedCommission } from "./commission.simulation.js";
import { reconcileReferralCommissions } from "./commission.referral.js";
import { recordCommissionFulfillmentCosts } from "./commission.fulfillmentCosts.js";
import { commissionRecommendations } from "./commission.recommendations.js";
import { commissionPlanDraft, commissionPlanName, createCommissionPlan, listCommissionPlans, listCommissionPlanVersions,
  saveCommissionPlanDraft, transitionCommissionPlan } from "./commission.plans.js";
import { applyCommissionDefaults, commissionDefaultsSchema, readCommissionDefaults, saveCommissionDefaults } from "./commission.defaults.js";
import { closeCommissionPeriod, getPeriodClosePolicy, previewCommissionPeriod, readCommissionPeriodStatement,
  renderCommissionPeriodStatement, reviewCommissionPeriod, setPeriodClosePolicy } from "./commission.periods.js";
import { renderHtmlToPdf } from "../purchaseComms/pdf.service.js";
import { createScorecardPolicy, listScorecards, scorecardPolicySchema, snapshotScorecard } from "./commission.scorecards.js";
import { listRuleDefinitions } from "../lossPrevention/rules.js";
import { commissionSplitSchema } from "../sales/schemas/sales.schema.js";
import { onlineCommissionOrder, setOnlineCommissionAttribution } from "./commission.online.js";
import {
  createRule, updateRule, listRules, listEntries, transitionCommissionRule, transitionEntry, getSalespersonPerformance,
  getTargetAchievements, listTargets, setTarget, reassignSalesperson, recordCommissionAdjustment, attributedSales,
} from "./commission.service.js";

const router = express.Router();
const read = [requireAuth, requireBusinessContext()] as const;
const team = [...read, requirePermission("commission.view")] as const;
const manage = [...read, requireFullAccess, requirePermission("commission.manage")] as const;
const id = z.coerce.number().int().positive().max(2_147_483_647);
const day = z.iso.date();
const money = z.number().min(0).max(999_999_999).multipleOf(0.01);
const range = z.object({ from: day, to: day }).refine(({ from, to }) =>
  from <= to && Date.parse(to) - Date.parse(from) <= 366 * 86400000,
"Select a date range of up to one year.");
const ledgerParams = z.object({
  status: z.enum(["calculated", "pending", "approved", "payable", "paid", "reversed"]).optional(),
  userId: id.optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});
const rule = z.object({
  name: z.string().trim().min(1).max(120),
  calcMethod: z.enum(["percentage_of_sales", "fixed_per_sale", "percentage_of_profit", "fixed_per_unit", "percentage_of_contribution"]),
  rate: z.number().min(0).max(1_000_000).multipleOf(0.0001),
  categoryId: id.nullish(), productId: id.nullish(), userId: id.nullish(), isActive: z.boolean().optional(), draft: z.boolean().optional(),
  useBusinessDefaults: z.boolean().optional(),
  policy: z.object({
    variantId: id.optional(), brandId: id.optional(), customerGroupId: id.optional(),
    locationId: id.optional(), channel: z.enum(saleChannelEnum.enumValues).optional(),
    startsOn: day.optional(), endsOn: day.optional(), minRevenue: money.optional(), maxAmount: money.optional(),
    monthlyLimit: money.optional(),
    clearanceActionId: id.optional(), inactivityDays: z.number().int().min(7).max(365).optional(),
    customerOutcome: z.enum(["first_verified_purchase", "repeat_purchase", "reactivation", "qualified_referral"]).optional(),
    memberUserIds: z.array(id).min(1).max(200).refine((ids) => new Set(ids).size === ids.length, "Select each assignee once.").optional(),
    minMarginPercent: z.number().min(0).max(100).optional(), priority: z.number().int().min(0).max(1000).optional(),
    paidAtCheckout: z.boolean().optional(), deferUntilPaid: z.boolean().optional(), deferUntilDelivered: z.boolean().optional(),
    earnByInstallment: z.boolean().optional(),
    includeFulfillmentCosts: z.boolean().optional(),
    stack: z.boolean().optional(), source: z.enum(["sale", "due_collection"]).optional(),
  }).optional(),
});

function readInput<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid commission request.");
  return parsed.data;
}

function action(message: string, handler: (req: Request, res: Response) => Promise<unknown>, status = 200): RequestHandler {
  return async (req, res) => {
    try {
      const data = await handler(req, res);
      if (!res.headersSent) res.status(status).json({ success: true, data });
    } catch (error) {
      sendSafeError(res, error, message);
    }
  };
}

async function locationsFor(req: Request) {
  const locationId = await resolveOptionalLocationParam(req);
  return locationId === undefined ? getAssignedLocationScope(req) : [locationId];
}

async function requireBusinessWide(req: Request) {
  if (await getAssignedLocationScope(req) !== null) throw new ForbiddenError("Business-wide commission access is required.");
}

router.get("/api/commission/salespeople", ...read, requirePermission("pos.create_sale"), requireLocationAccess(),
  action("Unable to load salespeople.", async (req) => listEligibleSalespeople(db, getBusinessId(req), getLocationId(req))));

const onlineAttributionPath = "/api/commission/online-orders/:orderId/attribution";
router.get(onlineAttributionPath, ...manage, requirePermission("orders.assign"), action("Unable to load order commission attribution.", async (req) => {
  const businessId = getBusinessId(req);
  const [order] = await db.select({ locationId: sales.locationId, attribution: sales.commissionAttribution,
    calculated: sales.commissionCalculatedAt, status: sales.status, fulfillment: sales.fulfillmentStatus })
    .from(sales).where(onlineCommissionOrder(businessId, readInput(id, req.params.orderId)));
  if (!order) throw new NotFoundError("Online order not found.");
  assertLocationInScope(order.locationId, await getAssignedLocationScope(req));
  const editable = order.locationId !== null && order.calculated === null
    && (order.status === "pending" || order.status === "completed")
    && !["delivered", "picked_up", "partially_returned", "returned", "return_requested"].includes(order.fulfillment);
  return { attribution: order.attribution ?? [], editable,
    members: editable ? await listEligibleSalespeople(db, businessId, order.locationId) : [] };
}));
router.put(onlineAttributionPath, ...manage, requirePermission("orders.assign"), action("Unable to save order commission attribution.", async (req) => {
  const shares = readInput(z.union([z.tuple([]), commissionSplitSchema]), req.body?.shares);
  return setOnlineCommissionAttribution(getBusinessId(req), readInput(id, req.params.orderId), req.user!.id, await getAssignedLocationScope(req), shares);
}));

router.get("/api/commission/attribution-settings", ...read, action("Unable to load attribution settings.", async (req) =>
  getCommissionAttributionMode(db, getBusinessId(req))));
router.patch("/api/commission/attribution-settings", ...manage, action("Unable to save attribution settings.", async (req) => {
  await requireBusinessWide(req);
  const businessId = getBusinessId(req);
  const mode = readInput(z.enum(["selected_optional", "selected_required", "cashier", "disabled"]), req.body?.mode);
  return db.transaction(async (tx) => {
    await tx.update(businesses).set({ commissionAttributionMode: mode }).where(eq(businesses.id, businessId));
    await recordAuditInTx(tx, { businessId, actorUserId: req.user!.id, action: "commission.attribution_mode_changed",
      entityType: "business", entityId: businessId, afterState: { mode },
    });
    return mode;
  });
}));

router.get("/api/commission/members", ...team, action("Unable to load commission eligibility.", async (req) => {
  await requireBusinessWide(req);
  return db.select({ membershipId: businessMemberships.id, userId: users.id, fullName: users.fullName,
    eligible: businessMemberships.commissionEligible, status: businessMemberships.status,
  }).from(businessMemberships).innerJoin(users, eq(users.id, businessMemberships.userId))
    .where(eq(businessMemberships.businessId, getBusinessId(req))).orderBy(users.fullName, users.id);
}));

router.patch("/api/commission/members/:membershipId", ...manage, action("Unable to update commission eligibility.", async (req) => {
  await requireBusinessWide(req);
  const businessId = getBusinessId(req);
  const membershipId = readInput(id, req.params.membershipId);
  const { eligible } = readInput(z.object({ eligible: z.boolean() }), req.body);
  return db.transaction(async (tx) => {
    const [member] = await tx.update(businessMemberships).set({ commissionEligible: eligible })
      .where(and(eq(businessMemberships.id, membershipId), eq(businessMemberships.businessId, businessId))).returning();
    if (!member) throw new NotFoundError("Business membership not found.");
    await recordAuditInTx(tx, { businessId, actorUserId: req.user!.id, action: "commission.eligibility_changed",
      entityType: "business_membership", entityId: membershipId, afterState: { eligible },
    });
    return { membershipId, eligible };
  });
}));

router.get("/api/commission/rules", ...team, action("Unable to load commission rules.", async (req) => {
  const allowed = await getAssignedLocationScope(req);
  const rules = await listRules(getBusinessId(req));
  return allowed === null ? rules : rules.filter((item) => item.policy.locationId != null && allowed.includes(item.policy.locationId));
}));
router.get("/api/commission/plans", ...read, requirePermission("commission.plan.publish"), action(
  "Unable to load commission plans.", async (req) => listCommissionPlans(getBusinessId(req))));
router.get("/api/commission/plans/:planId/versions", ...read, requirePermission("commission.plan.publish"), action(
  "Unable to load commission plan versions.", async (req) => listCommissionPlanVersions(getBusinessId(req), readInput(id, req.params.planId),
    await getAssignedLocationScope(req) === null)));
router.post("/api/commission/plans", ...manage, action("Unable to create the commission plan.", async (req) => {
  await requireBusinessWide(req);
  return createCommissionPlan(getBusinessId(req), req.user!.id, readInput(commissionPlanName, req.body).name);
}, 201));
router.put("/api/commission/plans/:planId/draft", ...manage, action("Unable to save the commission plan draft.", async (req) => {
  await requireBusinessWide(req);
  return saveCommissionPlanDraft(getBusinessId(req), req.user!.id, readInput(id, req.params.planId), readInput(commissionPlanDraft, req.body));
}));
router.post("/api/commission/plans/:planId/versions/:versionId/review", ...read, requireFullAccess,
  requirePermission("commission.plan.publish"), action("Unable to review the commission plan.", async (req) => {
    const operation = readInput(z.enum(["submit", "return", "publish"]), req.body?.action);
    if (operation === "submit") await requireBusinessWide(req);
    return transitionCommissionPlan(getBusinessId(req), req.user!.id, readInput(id, req.params.planId),
      readInput(id, req.params.versionId), operation);
  }));

router.get("/api/commission/rule-defaults", ...manage, action("Unable to load commission rule defaults.", async (req) => {
  await requireBusinessWide(req);
  return readCommissionDefaults(getBusinessId(req));
}));
router.put("/api/commission/rule-defaults", ...manage, requirePermission("payroll.approve"),
  action("Unable to update commission rule defaults.", async (req) => {
    await requireBusinessWide(req);
    const { defaults } = readInput(z.object({ defaults: commissionDefaultsSchema }), req.body);
    return saveCommissionDefaults(getBusinessId(req), req.user!.id, defaults);
  }));
router.post("/api/commission/rules", ...manage, action("Unable to create the commission rule.", async (req) => {
  await requireBusinessWide(req);
  return createRule(getBusinessId(req), req.user!.id, readInput(rule, req.body));
}, 201));
router.patch("/api/commission/rules/:ruleId", ...manage, action("Unable to update the commission rule.", async (req) => {
  await requireBusinessWide(req);
  return updateRule(getBusinessId(req), req.user!.id, readInput(id, req.params.ruleId), readInput(rule.partial(), req.body));
}));
router.post("/api/commission/rules/:ruleId/publication", ...manage, action("Unable to change plan publication.", async (req) => {
  await requireBusinessWide(req);
  const operation = readInput(z.enum(["submit", "return", "publish", "archive"]), req.body?.action);
  if ((operation === "publish" || operation === "return" || operation === "archive")
    && !hasPermission(req.membership?.permissions ?? [], "payroll.approve")) {
    throw new ForbiddenError("Commission plan review requires approval permission.");
  }
  return transitionCommissionRule(getBusinessId(req), readInput(id, req.params.ruleId), req.user!.id, operation);
}));
router.post("/api/commission/rules/:ruleId/simulate", ...team, requirePermission("products.view_cost"),
  requireFeature("advancedReports"), action("Unable to simulate this commission rate.", async (req) => {
    await requireBusinessWide(req);
    const dates = readInput(range, req.body);
    const { rate } = readInput(rule.pick({ rate: true }), req.body);
    return simulateHistoricalCommissionRate(getBusinessId(req), readInput(id, req.params.ruleId), { ...dates, rate });
  }));
router.post("/api/commission/simulate-eligibility", ...team, requirePermission("products.view_cost"),
  requireFeature("advancedReports"), action("Unable to simulate the proposed commission plan.", async (req) => {
    await requireBusinessWide(req);
    const input = await applyCommissionDefaults(getBusinessId(req), { ...readInput(range, req.body), ...readInput(rule, req.body) });
    return simulateProposedCommission(getBusinessId(req), input);
  }));

router.post("/api/commission/referrals/reconcile", ...manage, requirePermission("payroll.approve"),
  action("Unable to reconcile referral commissions.", async (req) => reconcileReferralCommissions(
    getBusinessId(req), req.user!.id, await getAssignedLocationScope(req))));
router.put("/api/commission/online-orders/:orderId/fulfillment-costs", ...manage, requirePermission("payroll.approve"),
  action("Unable to save commission fulfillment costs.", async (req) => recordCommissionFulfillmentCosts(
    getBusinessId(req), readInput(id, req.params.orderId), req.user!.id, await getAssignedLocationScope(req),
    readInput(z.object({ deliveryAmount: money.nullable(), packagingAmount: money, reference: z.string().trim().min(3).max(160) }), req.body))));
router.get("/api/commission/entries", ...team, action("Unable to load commission entries.", async (req) =>
  listEntries(getBusinessId(req), { ...readInput(ledgerParams, req.query), allowedLocations: await locationsFor(req),
    redactBasis: !hasPermission(req.membership?.permissions ?? [], "products.view_cost") })));
router.get("/api/commission/risk-queue", ...team, requirePermission("audit.view"), action("Unable to load the commission review queue.", async (req) => {
  const businessId = getBusinessId(req);
  const scope = await locationsFor(req);
  const { from, to } = readInput(range, req.query);
  const timezone = await getBusinessTimezone(db, businessId);
  const { rows } = await db.execute(sql`
    WITH invoices AS MATERIALIZED (
      SELECT s.id,s.location_id,s.invoice_number,s.created_at,s.final_total,s.commission_attribution,e.id AS entry_id
      FROM sales s JOIN LATERAL (SELECT entry.id FROM commission_entries entry WHERE entry.business_id=s.business_id
        AND entry.sale_id=s.id AND entry.amount>0 ORDER BY entry.id LIMIT 1) e ON true
      WHERE s.business_id=${businessId} AND (${scope === null ? sql`true` : inArray(sql`s.location_id`, scope)})
        AND s.created_at >= (${from}::date::timestamp AT TIME ZONE ${timezone})
        AND s.created_at < ((${to}::date+1)::timestamp AT TIME ZONE ${timezone})
    ), reviewed AS (
      SELECT s.id AS "saleId", s.entry_id AS "entryId", s.location_id AS "locationId",s.invoice_number AS "invoiceNumber",s.created_at,
        array_remove(ARRAY[
          CASE WHEN changes.reassigned THEN 'historical_reassignment' END,
          CASE WHEN changes.count >= 3 THEN 'repeated_attribution_changes' END,
          CASE WHEN s.final_total > 0 AND refunds.amount >= s.final_total/2 THEN 'high_refund_share' END,
          CASE WHEN jsonb_array_length(s.commission_attribution) > 4 THEN 'many_commission_recipients' END
        ],NULL) AS signals
      FROM invoices s LEFT JOIN LATERAL (SELECT bool_or(a.action='sale.salesperson_reassigned') AS reassigned,count(*) AS count
        FROM audit_log a WHERE a.business_id=${businessId} AND a.entity_type='sale' AND a.entity_id=s.id
          AND a.action IN ('sale.salesperson_reassigned','commission.online_attributed')) changes ON true
      LEFT JOIN LATERAL (SELECT sum(r.refund_total) AS amount FROM sale_refunds r WHERE r.business_id=${businessId} AND r.sale_id=s.id) refunds ON true
    ) SELECT "saleId", "entryId", "locationId", "invoiceNumber", signals FROM reviewed
      WHERE cardinality(signals)>0 ORDER BY created_at DESC,"saleId" DESC LIMIT 100
  `);
  return rows;
}));
router.get("/api/commission/recommendations", ...team, requirePermission("products.view_cost"), requireFeature("advancedReports"),
  action("Unable to load incentive recommendations.", async (req) => {
    await requireBusinessWide(req);
    const { from, to } = readInput(range, req.query);
    return commissionRecommendations(getBusinessId(req), from, to);
  }));
router.get("/api/commission/entries/:entryId/risk", ...team, requirePermission("audit.view"),
  action("Unable to load related loss prevention alerts.", async (req) => {
    const businessId = getBusinessId(req);
    const [sale] = await db.select({ id: sales.id, locationId: sales.locationId }).from(commissionEntries)
      .innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
      .where(and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, readInput(id, req.params.entryId))));
    if (!sale) throw new NotFoundError("Commission entry not found.");
    const scope = await getAssignedLocationScope(req);
    assertLocationInScope(sale.locationId, scope);
    const allowedRules = listRuleDefinitions((permission) => hasPermission(req.membership?.permissions, permission)).map((rule) => rule.id);
    const alerts = await db.selectDistinct({ id: lossPreventionAlerts.id, status: lossPreventionAlerts.status,
      severity: lossPreventionAlerts.severity, lastSeenAt: lossPreventionAlerts.lastSeenAt })
      .from(lossPreventionAlerts)
      .innerJoin(lossPreventionRules, and(eq(lossPreventionRules.businessId, businessId), eq(lossPreventionRules.id, lossPreventionAlerts.ruleId)))
      .innerJoin(lossPreventionAlertOccurrences, and(eq(lossPreventionAlertOccurrences.businessId, businessId),
        eq(lossPreventionAlertOccurrences.alertId, lossPreventionAlerts.id)))
      .innerJoin(auditLog, and(eq(auditLog.businessId, businessId), eq(auditLog.id, lossPreventionAlertOccurrences.auditEventId)))
      .where(and(eq(lossPreventionAlerts.businessId, businessId), inArray(lossPreventionRules.ruleKey, allowedRules),
        scope ? inArray(lossPreventionAlerts.locationId, scope) : undefined,
        inArray(lossPreventionAlerts.status, [...openAlertStatuses]),
        sql`((${auditLog.entityType} = 'sale' AND ${auditLog.entityId} = ${sale.id})
          OR ${auditLog.metadata}->>'saleId' = ${String(sale.id)})`))
      .orderBy(desc(lossPreventionAlerts.lastSeenAt)).limit(10);
    const changes = await db.select({ action: auditLog.action }).from(auditLog).where(and(
      eq(auditLog.businessId, businessId), eq(auditLog.entityType, "sale"), eq(auditLog.entityId, sale.id),
      inArray(auditLog.action, ["sale.salesperson_reassigned", "commission.online_attributed"]),
    )).limit(3);
    const [invoice] = await db.select({ finalTotal: sales.finalTotal, attribution: sales.commissionAttribution,
      refundTotal: sql<number>`coalesce((select sum(r.refund_total) from sale_refunds r
        where r.sale_id=${sales.id} and r.business_id=${businessId}),0)::float8` })
      .from(sales).where(and(eq(sales.id, sale.id), eq(sales.businessId, businessId)));
    const signals: string[] = [];
    if (changes.some(({ action }) => action === "sale.salesperson_reassigned")) signals.push("historical_reassignment");
    if (changes.length >= 3) signals.push("repeated_attribution_changes");
    if (invoice && Number(invoice.finalTotal) > 0 && invoice.refundTotal >= Number(invoice.finalTotal) / 2) {
      signals.push("high_refund_share");
    }
    if ((invoice?.attribution?.length ?? 0) > 4) signals.push("many_commission_recipients");
    return { alerts, signals };
  }));
router.get("/api/commission/me", ...read, action("Unable to load your commission statement.", async (req) => {
  const filters = readInput(ledgerParams.omit({ userId: true }), req.query);
  return listEntries(getBusinessId(req), { ...filters, userId: req.user!.id, personal: true });
}));
router.get("/api/commission/leaderboard", ...read, action("Unable to load the sales leaderboard.", async (req) => {
  const businessId = getBusinessId(req);
  const [business] = await db.select({ metric: businesses.commissionLeaderboardMetric }).from(businesses).where(eq(businesses.id, businessId));
  const metric = business?.metric ?? "disabled";
  if (metric === "disabled") return { metric, rows: [] };
  const today = await todayForBusiness(db, businessId);
  const scopes = await getAssignedLocationScope(req);
  const score = metric === "transactions" ? sql`count(*) FILTER (WHERE revenue>0)` : sql`round(sum(revenue*share),2)`;
  const { rows } = await db.execute(sql`${attributedSales(businessId, scopes, today.slice(0, 7) + "-01", today)}
    SELECT attributed.user_id AS "userId", u.full_name AS name, (${score})::text AS score
    FROM attributed JOIN users u ON u.id=attributed.user_id JOIN business_memberships m ON m.business_id=${businessId} AND m.user_id=u.id
    WHERE u.is_active AND m.status='active' GROUP BY attributed.user_id,u.id HAVING ${score} > 0
    ORDER BY ${score} DESC,u.id LIMIT 25`);
  return { metric, rows };
}));
router.patch("/api/commission/leaderboard", ...manage, action("Unable to update leaderboard visibility.", async (req) => {
  await requireBusinessWide(req);
  const { metric } = readInput(z.object({ metric: z.enum(["disabled", "transactions", "revenue"]) }), req.body);
  const businessId = getBusinessId(req);
  await db.transaction(async (tx) => {
    await tx.update(businesses).set({ commissionLeaderboardMetric: metric }).where(eq(businesses.id, businessId));
    await recordAuditInTx(tx, { businessId, actorUserId: req.user!.id, entityType: "business", entityId: businessId,
      action: "commission.leaderboard_changed", afterState: { metric } });
  });
  return { metric };
}));
router.get("/api/commission/me/statement", ...read, action("Unable to export your commission statement.", async (req, res) => {
  const { rows } = await listEntries(getBusinessId(req), { userId: req.user!.id, personal: true,
    limit: 50, offset: readInput(ledgerParams.pick({ offset: true }), req.query).offset });
  const cell = (value: unknown) => {
    const text = String(value ?? "");
    const safe = typeof value === "number" || !/^[\t\r\n ]*[=+@-]/.test(text) ? text : "'" + text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const csv = [["Entry", "Sale", "Rule", "Status", "Amount", "Settled", "Payable", "Refund", "Created at"],
    ...rows.map((row) => [row.id, row.saleId, row.ruleName, row.status, row.amount, row.settled,
      row.outstanding, row.refundId, row.createdAt.toISOString()])].map((record) => record.map(cell).join(",")).join("\r\n");
  res.attachment("commission-statement.csv").type("text/csv").send(csv);
}));
router.post("/api/commission/entries/:entryId/status", ...manage, requirePermission("payroll.approve"), action("Unable to update the commission entry.", async (req) => {
  const input = readInput(z.object({ status: z.enum(["approved", "payable"]), reason: z.string().trim().max(500).optional(),
    dueOn: day.optional() }), req.body);
  return transitionEntry(getBusinessId(req), req.user!.id, readInput(id, req.params.entryId),
    input.status, input.reason, await getAssignedLocationScope(req), input.dueOn);
}));
router.post("/api/commission/entries/:entryId/review-hold", ...manage, requirePermission("audit.view"), requirePermission("payroll.approve"),
  action("Unable to update the commission review hold.", async (req) => updateCommissionReviewHold(getBusinessId(req), req.user!.id,
    readInput(id, req.params.entryId), await getAssignedLocationScope(req), readInput(z.object({
      action: z.enum(["hold", "release"]), reason: z.string().trim().min(5).max(500),
    }), req.body))));
router.get("/api/commission/entries/:entryId/settlements", ...manage, requirePermission("payroll.pay"), action(
  "Unable to load commission settlements.", async (req) => listCommissionSettlements(getBusinessId(req),
    readInput(id, req.params.entryId), await getAssignedLocationScope(req))));
router.post("/api/commission/entries/:entryId/settlements", ...manage, requirePermission("payroll.pay"), action(
  "Unable to record commission settlement.", async (req) => {
    const input = readInput(z.object({ clientKey: z.uuid(), amount: money.refine((amount) => amount > 0),
      method: z.enum(["cash", "bank", "mobile"]), paymentAccountId: id, reference: z.string().trim().min(1).max(120),
      settledOn: day.optional() }), req.body);
    return settleCommission(getBusinessId(req), req.user!.id, readInput(id, req.params.entryId), await getAssignedLocationScope(req), input);
  }, 201));

router.post("/api/commission/approval-batches", ...manage, requirePermission("payroll.approve"), action(
  "Unable to approve the commission batch.", async (req) => {
    const input = readInput(z.object({ clientKey: z.uuid(), entryIds: z.array(id).min(1).max(50)
      .refine((ids) => ids.length === new Set(ids).size, "Select each entry once."),
    dueOn: day.optional(), reason: z.string().trim().max(500).optional() }), req.body);
    return approveCommissionBatch(getBusinessId(req), req.user!.id, await getAssignedLocationScope(req), input);
  }, 201));
router.post("/api/commission/settlement-batches", ...manage, requirePermission("payroll.pay"), action(
  "Unable to settle the commission batch.", async (req) => {
    const input = readInput(z.object({ clientKey: z.uuid(), paymentAccountId: id, method: z.enum(["cash", "bank", "mobile"]),
      reference: z.string().trim().min(1).max(120), settledOn: day.optional(),
      allocations: z.array(z.object({ entryId: id, amount: money.refine((value) => value > 0) })).min(1).max(50)
        .refine((rows) => new Set(rows.map((row) => row.entryId)).size === rows.length, "Allocate to each entry once.") }), req.body);
    return settleCommissionBatch(getBusinessId(req), req.user!.id, await getAssignedLocationScope(req), input);
  }, 201));
router.post("/api/commission/settlements/:settlementId/reverse", ...manage, requirePermission("payroll.pay"), action(
  "Unable to reverse the commission settlement.", async (req) => reverseCommissionSettlement(getBusinessId(req),
    readInput(id, req.params.settlementId), req.user!.id, await getAssignedLocationScope(req),
    readInput(z.string().trim().min(5).max(500), req.body?.reason))));
router.post("/api/commission/settlements/:settlementId/recoveries", ...manage, requirePermission("payroll.pay"), action(
  "Unable to record the commission recovery.", async (req) => recordCommissionRecovery(getBusinessId(req),
    readInput(id, req.params.settlementId), req.user!.id, await getAssignedLocationScope(req), readInput(z.object({ clientKey: z.uuid(),
      amount: money.refine((value) => value > 0), reference: z.string().trim().min(1).max(120), reason: z.string().trim().min(5).max(500),
    }), req.body)), 201));
router.post("/api/commission/entries/:entryId/reconcile-legacy", ...manage, requirePermission("payroll.approve"), action(
  "Unable to reconcile the historical approval.", async (req) => reconcileLegacyCommission(getBusinessId(req), req.user!.id,
    readInput(id, req.params.entryId), await getAssignedLocationScope(req), readInput(z.object({ amount: money.refine((value) => value > 0),
      journalId: id.optional(), reason: z.string().trim().min(5).max(500),
    }), req.body))));

router.get("/api/commission/dashboard", ...team, action("Unable to load the commission dashboard.", async (req) => {
  const { from, to } = readInput(range, req.query);
  return getCommissionDashboard(getBusinessId(req), await locationsFor(req), from, to,
    hasPermission(req.membership?.permissions ?? [], "reports.profit.view"));
}));
router.get("/api/commission/employees/:userId/profile", ...team, action("Unable to load the employee commission profile.", async (req) => {
  await requireBusinessWide(req);
  const { from, to } = readInput(range, req.query);
  const permissions = req.membership?.permissions ?? [];
  return getCommissionEmployeeProfile(getBusinessId(req), readInput(id, req.params.userId), await locationsFor(req), from, to,
    { profit: hasPermission(permissions, "reports.profit.view"), cost: hasPermission(permissions, "products.view_cost"),
      payroll: hasPermission(permissions, "payroll.view") });
}));
router.get("/api/commission/performance", ...team, action("Unable to load salesperson performance.", async (req) => {
  const { from, to } = readInput(range, req.query);
  return getSalespersonPerformance(getBusinessId(req), await locationsFor(req), from, to, undefined,
    hasPermission(req.membership?.permissions ?? [], "reports.profit.view"));
}));
router.get("/api/commission/scorecards", ...team, requirePermission("reports.profit.view"), requireFeature("advancedReports"),
  action("Unable to load scorecards.", async (req) => { await requireBusinessWide(req); return listScorecards(getBusinessId(req)); }));
router.post("/api/commission/scorecards/policies", ...manage, requirePermission("reports.profit.view"), requireFeature("advancedReports"),
  action("Unable to save scorecard policy.", async (req) => {
    await requireBusinessWide(req);
    return createScorecardPolicy(getBusinessId(req), req.user!.id, readInput(scorecardPolicySchema, req.body));
  }, 201));
router.post("/api/commission/scorecards/policies/:policyId/snapshot", ...manage, requirePermission("reports.profit.view"), requireFeature("advancedReports"),
  action("Unable to save scorecard snapshot.", async (req) => {
    await requireBusinessWide(req);
    const { from, to } = readInput(range, req.body);
    return snapshotScorecard(getBusinessId(req), req.user!.id, readInput(id, req.params.policyId), from, to);
  }, 201));
router.get("/api/commission/me/policies", ...read, action("Unable to load your commission policies.", async (req) =>
  getPersonalCommissionPolicies(getBusinessId(req), req.user!.id, await getAssignedLocationScope(req))));
router.get("/api/commission/me/performance", ...read, action("Unable to load your sales performance.", async (req) => {
  const { from, to } = readInput(range, req.query);
  return getSalespersonPerformance(getBusinessId(req), null, from, to, req.user!.id);
}));
router.get("/api/commission/me/targets", ...read, action("Unable to load your targets.", async (req) =>
  getTargetAchievements(getBusinessId(req), null, req.user!.id, hasPermission(req.membership?.permissions ?? [], "reports.profit.view"))));

router.post("/api/sales/:saleId/reassign-salesperson", ...manage, action("Unable to reassign the salesperson.", async (req) => {
  const { salespersonUserId, reason } = readInput(z.object({ salespersonUserId: id.nullable(),
    reason: z.string().trim().min(3).max(500) }), req.body);
  await reassignSalesperson(getBusinessId(req), req.user!.id, readInput(id, req.params.saleId),
    salespersonUserId, await getAssignedLocationScope(req), reason);
}));

router.get("/api/targets", ...team, action("Unable to load targets.", async (req) => {
  await requireBusinessWide(req);
  return listTargets(getBusinessId(req), undefined, hasPermission(req.membership?.permissions ?? [], "reports.profit.view"));
}));
router.get("/api/targets/achievement", ...team, action("Unable to load target achievements.", async (req) => {
  await requireBusinessWide(req);
  return getTargetAchievements(getBusinessId(req), await locationsFor(req), undefined,
    hasPermission(req.membership?.permissions ?? [], "reports.profit.view"));
}));
router.put("/api/targets", ...manage, requirePermission("targets.manage"), action("Unable to save the target.", async (req) => {
  await requireBusinessWide(req);
  const input = readInput(z.object({
    userId: id, periodType: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly", "custom"]),
    periodStart: day, periodEnd: day, targetAmount: money,
    metric: z.enum(["revenue", "gross_profit", "quantity", "transactions", "average_order_value", "collections", "customer_acquisition", "customer_retention"]).optional(),
    scope: z.object({ memberUserIds: z.array(id).min(1).max(100).optional(), branchWide: z.boolean().optional(), locationId: id.optional(),
      productId: id.optional(), categoryId: id.optional(), brandId: id.optional() }).optional(),
  }), req.body);
  if (input.metric === "gross_profit" && !hasPermission(req.membership?.permissions ?? [], "reports.profit.view")) {
    throw new ForbiddenError("Profit reporting permission is required for gross profit targets.");
  }
  return setTarget(getBusinessId(req), req.user!.id, input);
}));

router.get("/api/commission/periods", ...team, action("Unable to load commission periods.", async (req) => {
  await requireBusinessWide(req);
  return db.select().from(commissionPeriods).where(eq(commissionPeriods.businessId, getBusinessId(req)));
}));
const periodRange = z.object({ startOn: day, endOn: day.optional() });
router.get("/api/commission/periods/preview", ...read, requirePermission("commission.period.review"),
  action("Unable to check the commission period.", async (req) => {
    const input = readInput(periodRange, req.query);
    return previewCommissionPeriod(getBusinessId(req), input.startOn, input.endOn);
  }));
router.post("/api/commission/periods/review", ...read, requireFullAccess, requirePermission("commission.period.review"),
  action("Unable to review the commission period.", async (req) => {
    const input = readInput(periodRange.extend({ action: z.enum(["request", "approve"]) }), req.body);
    return reviewCommissionPeriod(getBusinessId(req), req.user!.id, input.startOn, input.endOn, input.action);
  }));
router.get("/api/commission/periods/close-policy", ...manage, action("Unable to load the commission close policy.", async (req) => {
  await requireBusinessWide(req);
  return getPeriodClosePolicy(getBusinessId(req));
}));
router.put("/api/commission/periods/close-policy", ...manage, requirePermission("payroll.approve"),
  action("Unable to save the commission close policy.", async (req) => {
    await requireBusinessWide(req);
    const { requiresReview } = readInput(z.object({ requiresReview: z.boolean() }), req.body);
    return setPeriodClosePolicy(getBusinessId(req), req.user!.id, requiresReview);
  }));
router.post("/api/commission/periods/close", ...manage, requirePermission("payroll.approve"), action("Unable to close the commission period.", async (req) => {
  await requireBusinessWide(req);
  const input = readInput(periodRange, req.body);
  return closeCommissionPeriod(getBusinessId(req), req.user!.id, input.startOn, input.endOn);
}));
router.get("/api/commission/me/closed-periods", ...read, action("Unable to load your closed commission periods.", async (req) => {
  const businessId = getBusinessId(req);
  return db.select({ startOn: commissionPeriods.startOn, endOn: commissionPeriods.endOn }).from(commissionPeriods)
    .where(and(eq(commissionPeriods.businessId, businessId), sql`(EXISTS (SELECT 1 FROM commission_period_statement_rows s
      WHERE s.business_id=${businessId} AND s.start_on=${commissionPeriods.startOn} AND s.snapshot->>'userId'=${String(req.user!.id)})
      OR EXISTS (SELECT 1 FROM commission_period_balances balance
      WHERE balance.business_id=${businessId} AND balance.start_on=${commissionPeriods.startOn} AND balance.user_id=${req.user!.id}))`))
    .orderBy(desc(commissionPeriods.startOn)).limit(100);
}));
router.get("/api/commission/me/closed-periods/:startOn/statement", ...read, action("Unable to load your closed commission statement.", async (req, res) => {
  const startOn = readInput(day, req.params.startOn);
  const statement = await readCommissionPeriodStatement(getBusinessId(req), startOn, req.user!.id);
  if (!statement.rows.length && !statement.balances.length) throw new NotFoundError("Commission statement not found.");
  const format = readInput(z.enum(["preview", "pdf"]).default("preview"), req.query.format);
  if (format === "preview") return statement;
  const pdf = await renderHtmlToPdf(renderCommissionPeriodStatement(statement));
  res.attachment(`commission-${startOn}.pdf`).type("application/pdf").send(pdf);
}));

router.get("/api/commission/alert-settings", ...manage, action("Unable to load commission alert settings.", async (req) => {
  await requireBusinessWide(req);
  return readCommissionAlertSettings(getBusinessId(req));
}));
router.put("/api/commission/alert-settings", ...manage, action("Unable to save commission alert settings.", async (req) => {
  await requireBusinessWide(req);
  return saveCommissionAlertSettings(getBusinessId(req), req.user!.id, readInput(alertSettingsSchema, req.body));
}));
router.post("/api/commission/alerts/evaluate", ...manage, action("Unable to evaluate commission alerts.", async (req) => {
  await requireBusinessWide(req);
  return evaluateCommissionAlerts(getBusinessId(req));
}));

router.get("/api/commission/teams", ...team, action("Unable to load commission teams.", async (req) => {
  await requireBusinessWide(req);
  return listCommissionTeams(getBusinessId(req));
}));
router.post("/api/commission/teams", ...manage, requireFeature("advancedReports"), action("Unable to create the commission team.", async (req) => {
  await requireBusinessWide(req);
  return createCommissionTeam(getBusinessId(req), req.user!.id, readInput(teamSchema, req.body));
}, 201));
router.get("/api/commission/teams/:teamId/rosters", ...team, action("Unable to load commission rosters.", async (req) => {
  await requireBusinessWide(req);
  return listCommissionRosters(getBusinessId(req), readInput(id, req.params.teamId));
}));
router.post("/api/commission/teams/:teamId/rosters", ...manage, requireFeature("advancedReports"), action("Unable to schedule the commission roster.", async (req) => {
  await requireBusinessWide(req);
  return scheduleCommissionRoster(getBusinessId(req), req.user!.id, readInput(id, req.params.teamId), readInput(rosterSchema, req.body));
}, 201));

router.get("/api/commission/incentives", ...team, action("Unable to load incentives.", async (req) => {
  await requireBusinessWide(req);
  return listIncentives(getBusinessId(req));
}));
router.post("/api/commission/incentives/preview", ...team, requireFeature("advancedReports"), action("Unable to simulate the incentive.", async (req) => {
  await requireBusinessWide(req);
  return previewIncentive(getBusinessId(req), readInput(incentiveSchema, req.body));
}));
router.post("/api/commission/incentives", ...manage, requireFeature("advancedReports"), action("Unable to create the incentive.", async (req) => {
  await requireBusinessWide(req);
  return createIncentive(getBusinessId(req), req.user!.id, readInput(incentiveSchema, req.body));
}, 201));
router.post("/api/commission/incentives/:incentiveId/reconcile", ...manage, action("Unable to reconcile the incentive.", async (req) => {
  await requireBusinessWide(req);
  return reconcileIncentive(getBusinessId(req), req.user!.id, readInput(id, req.params.incentiveId));
}));

router.post("/api/commission/entries/:entryId/adjustments", ...manage, requirePermission("payroll.approve"), action(
  "Unable to record the commission adjustment.", async (req) => {
    const adjustment = money.refine((amount) => amount > 0);
    const input = readInput(z.object({ clientKey: z.uuid(), reduction: adjustment.optional(), increase: adjustment.optional(),
      reason: z.string().trim().min(5).max(500) }).refine(
        (value) => (value.reduction === undefined) !== (value.increase === undefined), "Specify one adjustment direction.",
      ), req.body);
    return recordCommissionAdjustment(getBusinessId(req), req.user!.id, readInput(id, req.params.entryId),
      await getAssignedLocationScope(req), input);
  }, 201));

router.get("/api/commission/disputes", ...team, action("Unable to load commission disputes.", async (req) =>
  listDisputes(getBusinessId(req), await locationsFor(req))));
router.get("/api/commission/me/disputes", ...read, action("Unable to load your disputes.", async (req) =>
  listDisputes(getBusinessId(req), null, req.user!.id)));
router.post("/api/commission/me/entries/:entryId/disputes", ...read, requireFullAccess, action("Unable to submit the dispute.", async (req) =>
  openDispute(getBusinessId(req), req.user!.id, readInput(id, req.params.entryId), readInput(openDisputeSchema, req.body)), 201));
router.post("/api/commission/me/missing-earnings", ...read, requireFullAccess, action("Unable to submit the missing earning.", async (req) =>
  openMissingEarningDispute(getBusinessId(req), req.user!.id, readInput(missingEarningSchema, req.body)), 201));
router.post("/api/commission/me/disputes/:disputeId/respond", ...read, requireFullAccess, action("Unable to respond to the dispute.", async (req) =>
  updateDisputeReview(getBusinessId(req), req.user!.id, readInput(id, req.params.disputeId), null,
    { action: "respond", ...readInput(disputeResponseSchema, req.body) })));
router.post("/api/commission/disputes/:disputeId/review", ...manage, action("Unable to update the dispute review.", async (req) => {
  const input = readInput(disputeReviewSchema, req.body);
  if (input.awardAmount !== undefined && !hasPermission(req.membership?.permissions ?? [], "payroll.approve")) {
    throw new ForbiddenError("Payroll approval permission is required to record a missing earning.");
  }
  return updateDisputeReview(getBusinessId(req), req.user!.id, readInput(id, req.params.disputeId), await getAssignedLocationScope(req), input);
}));
router.post("/api/commission/disputes/:disputeId/resolve", ...manage, action("Unable to resolve the dispute.", async (req) =>
  updateDisputeReview(getBusinessId(req), req.user!.id, readInput(id, req.params.disputeId), await getAssignedLocationScope(req),
    { action: "legacy_resolve", note: readInput(z.string().trim().min(5).max(1000), req.body?.resolution) })));

export default router;
