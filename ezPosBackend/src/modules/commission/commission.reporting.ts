import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { NotFoundError } from "../../utils/handleError.js";
import { getBusinessTimezone, todayForBusiness } from "../../services/ledger.js";
import { attributedSales, getSalespersonPerformance, getTargetAchievements, listEntries, rulesEffectiveOn } from "./commission.service.js";
import { listEligibleSalespeople } from "./commission.attribution.js";
import { commissionExpenseCode } from "./commission.finance.js";

export async function getPersonalCommissionPolicies(businessId: number, userId: number, scope: number[] | null) {
  if (scope?.length === 0 || !(await listEligibleSalespeople(db, businessId, null, [userId])).length) return [];
  const today = await todayForBusiness(db, businessId);
  const rules = await rulesEffectiveOn(db, businessId, today);
  return rules.filter(({ userId: assignee, policy, isActive }) => isActive
    && (assignee === userId || (assignee === null && (!policy.memberUserIds?.length || policy.memberUserIds.includes(userId))))
    && (scope === null || policy.locationId == null || scope.includes(policy.locationId))
    && (!policy.startsOn || policy.startsOn <= today) && (!policy.endsOn || policy.endsOn >= today))
    .slice(0, 100).map(({ id, name, calcMethod, rate, effectiveOn, categoryId, productId, policy }) => ({
      id, name, calcMethod, rate, effectiveOn, startsOn: policy.startsOn ?? null, endsOn: policy.endsOn ?? null,
      scopeLimited: productId !== null || categoryId !== null || policy.locationId != null || policy.variantId != null
        || policy.brandId != null || policy.customerGroupId != null || Boolean(policy.channel),
      eligibility: policy.source === "due_collection" ? "collection" : policy.paidAtCheckout ? "paid_at_checkout"
        : policy.deferUntilPaid ? "full_payment" : policy.earnByInstallment ? "installments" : "sale",
      requiresDelivery: policy.deferUntilDelivered === true, stacks: policy.stack === true,
      maxAmount: policy.maxAmount ?? null, monthlyLimit: policy.monthlyLimit ?? null,
    }));
}

export async function getCommissionEmployeeProfile(businessId: number, userId: number, scope: number[] | null, from: string, to: string,
  access: { profit: boolean; cost: boolean; payroll: boolean }) {
  const { rows: [employee] } = await db.execute<{ name: string; status: string; jobTitle: string | null; employeeCode: string | null }>(sql`
    SELECT u.full_name AS name, m.status,
      ${access.payroll ? sql`profile.designation` : sql`NULL`} AS "jobTitle",
      ${access.payroll ? sql`profile.employee_code` : sql`NULL`} AS "employeeCode"
    FROM business_memberships m JOIN users u ON u.id=m.user_id
    ${access.payroll ? sql`LEFT JOIN LATERAL (SELECT designation, employee_code FROM employees p
      WHERE p.business_id=m.business_id AND p.user_id=m.user_id ORDER BY p.id DESC LIMIT 1) profile ON true` : sql``}
    WHERE m.business_id=${businessId} AND m.user_id=${userId}`);
  if (!employee) throw new NotFoundError("Employee not found.");
  const today = await todayForBusiness(db, businessId);
  const [performance, ledger, targets, locations, rules] = await Promise.all([
    getSalespersonPerformance(businessId, scope, from, to, userId, access.profit),
    listEntries(businessId, { userId, allowedLocations: scope, redactBasis: !access.cost, limit: 20 }),
    getTargetAchievements(businessId, scope, userId, access.profit),
    db.execute<{ id: number; name: string }>(sql`SELECT l.id,l.name FROM user_location_assignments assignment
      JOIN locations l ON l.business_id=assignment.business_id AND l.id=assignment.location_id
      WHERE ${and(eq(sql`assignment.business_id`, businessId), eq(sql`assignment.user_id`, userId),
        scope === null ? undefined : inArray(sql`l.id`, scope))} ORDER BY l.name,l.id`),
    db.execute<{ id: number; name: string }>(sql`WITH current_rules AS (
        SELECT DISTINCT ON (coalesce(family_id,id)) id,name,user_id,policy,is_active FROM commission_rules
        WHERE business_id=${businessId} AND review_state='published' AND (effective_on IS NULL OR effective_on <= ${today}::date)
        ORDER BY coalesce(family_id,id),effective_on DESC NULLS LAST,id DESC
      ) SELECT id,name FROM current_rules
      WHERE is_active AND (user_id=${userId} OR policy->'memberUserIds' @> jsonb_build_array(${userId}::int))
        AND (NOT (policy ? 'startsOn') OR policy->>'startsOn' <= ${today})
        AND (NOT (policy ? 'endsOn') OR policy->>'endsOn' >= ${today})
        AND ${scope === null ? sql`true` : sql`(NOT (policy ? 'locationId') OR ${inArray(sql`(policy->>'locationId')::int`, scope)})`}
      ORDER BY name,id LIMIT 100`),
  ]);
  return { employee, locations: locations.rows, rules: rules.rows, performance: performance[0] ?? null, ledger, targets };
}

export async function getCommissionDashboard(businessId: number, scope: number[] | null, from: string, to: string, canSeeProfit: boolean) {
  const timezone = await getBusinessTimezone(db, businessId);
  const earnedEntry = sql`e.status <> 'calculated' AND (e.status <> 'reversed' OR (e.amount < 0 AND NOT EXISTS (
    SELECT 1 FROM commission_entries original WHERE original.business_id=e.business_id
      AND original.id=e.original_entry_id AND original.status='calculated'
  )))`;
  const [trends, breakdown, targets] = await Promise.all([
    db.execute<{ day: string; revenue: string; grossProfit: string | null; earned: string; expense: string }>(sql`
      ${attributedSales(businessId, scope, from, to)}, daily_sales AS (
        SELECT local_day, round(sum(revenue*share),2)::text AS revenue,
          ${canSeeProfit ? sql`CASE WHEN bool_and(gross_profit IS NOT NULL) THEN round(sum(gross_profit*share),2)::text END` : sql`NULL`} AS profit
        FROM attributed GROUP BY local_day
      ), daily_entries AS (
        SELECT (e.created_at AT TIME ZONE ${timezone})::date AS local_day,
          sum(e.amount) AS earned
        FROM commission_entries e JOIN sales s ON s.business_id=e.business_id AND s.id=e.sale_id
        WHERE e.business_id=${businessId} AND ${scope === null ? sql`true` : inArray(sql`s.location_id`, scope)}
          AND e.created_at >= (${from}::date::timestamp AT TIME ZONE ${timezone})
          AND e.created_at < ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone})
          AND ${earnedEntry}
        GROUP BY 1
      ), daily_expense AS (
        SELECT journal.entry_date AS local_day,sum(line.debit-line.credit) AS expense
        FROM chart_of_accounts account
        JOIN journal_entry_lines line ON line.business_id=account.business_id AND line.account_id=account.id
        JOIN journal_entries journal ON journal.business_id=line.business_id AND journal.id=line.entry_id
        WHERE account.business_id=${businessId} AND account.code=${commissionExpenseCode}
          AND journal.status IN ('posted','reversed') AND journal.entry_date BETWEEN ${from}::date AND ${to}::date
          AND ${scope === null ? sql`true` : inArray(sql`line.location_id`, scope)}
        GROUP BY journal.entry_date
      )
      SELECT timeline.day::date::text AS day, coalesce(s.revenue,'0') AS revenue, s.profit AS "grossProfit",
        coalesce(e.earned,0)::text AS earned, coalesce(expense.expense,0)::text AS expense
      FROM generate_series(${from}::date::timestamp,${to}::date::timestamp,'1 day'::interval) timeline(day)
      LEFT JOIN daily_sales s ON s.local_day=timeline.day LEFT JOIN daily_entries e ON e.local_day=timeline.day
      LEFT JOIN daily_expense expense ON expense.local_day=timeline.day ORDER BY timeline.day`),
    db.execute<{ dimension: string; label: string; amount: string }>(sql`
      WITH scoped AS (
        SELECT e.id,e.business_id,e.evidence,e.sale_id,e.amount,e.salesperson_user_id,s.location_id,s.channel
        FROM commission_entries e JOIN sales s ON s.business_id=e.business_id AND s.id=e.sale_id
        WHERE e.business_id=${businessId} AND ${scope === null ? sql`true` : inArray(sql`s.location_id`, scope)}
          AND e.created_at >= (${from}::date::timestamp AT TIME ZONE ${timezone})
          AND e.created_at < ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone})
          AND ${earnedEntry}
      ), dimensions AS (
        SELECT dim.dimension,dim.label,sum(e.amount) AS amount FROM scoped e
        JOIN users u ON u.id=e.salesperson_user_id LEFT JOIN locations l ON l.id=e.location_id AND l.business_id=e.business_id
        LEFT JOIN LATERAL (
          SELECT CASE WHEN count(DISTINCT coalesce(p.category_id,0))>1 THEN 'Mixed categories'
            ELSE coalesce(max(category.name),'Uncategorized') END AS label
          FROM jsonb_to_recordset(coalesce(e.evidence->'lines','[]'::jsonb)) line("saleItemId" int)
          JOIN sale_items i ON i.business_id=e.business_id AND i.sale_id=e.sale_id AND i.id=line."saleItemId"
          JOIN product_variants v ON v.business_id=i.business_id AND v.id=i.variant_id
          JOIN products p ON p.business_id=v.business_id AND p.id=v.product_id
          LEFT JOIN categories category ON category.business_id=p.business_id AND category.id=p.category_id
          HAVING count(*)>0
        ) category ON true
        CROSS JOIN LATERAL (VALUES ('Employee', u.full_name || ' (#' || u.id || ')'),('Location',coalesce(l.name,'Unassigned')),
          ('Channel',e.channel::text),('Product category',coalesce(category.label,'No item evidence'))) dim(dimension,label)
        GROUP BY dim.dimension,dim.label
      ), ranked AS (SELECT *, row_number() OVER (PARTITION BY dimension ORDER BY abs(amount) DESC,label) AS ranking FROM dimensions)
      SELECT dimension,label,amount::text FROM ranked WHERE ranking<=20 ORDER BY dimension,ranking`),
    getTargetAchievements(businessId, scope, undefined, canSeeProfit, { from, to }),
  ]);
  return { trends: trends.rows, breakdown: breakdown.rows, targets: [
    { label: "Achieved", count: targets.filter((target) => target.achievementPercent !== null && target.achievementPercent >= 100).length },
    { label: "80–99%", count: targets.filter((target) => target.achievementPercent !== null && target.achievementPercent >= 80 && target.achievementPercent < 100).length },
    { label: "Below 80%", count: targets.filter((target) => target.achievementPercent !== null && target.achievementPercent < 80).length },
    { label: "Unavailable", count: targets.filter((target) => target.achievementPercent === null).length },
  ] };
}
