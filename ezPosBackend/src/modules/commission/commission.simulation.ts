import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commissionEntries, commissionRules, type CommissionLineBasis } from "../../db/schema/commission.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { formatMinor } from "../../utils/money.js";
import { computeCommission, fractionOf, minor, ratio } from "./commission.calculations.js";
import type { CommissionMethod, CommissionRuleInput } from "./commission.service.js";

export function simulateProposedCommission(businessId: number, input: CommissionRuleInput & { from: string; to: string }) {
  const policy = input.policy ?? {};
  if (policy.source === "due_collection" || policy.customerOutcome || policy.clearanceActionId || policy.includeFulfillmentCosts
    || input.calcMethod === "percentage_of_contribution" || policy.paidAtCheckout || policy.deferUntilDelivered || policy.earnByInstallment) {
    throw new BadRequestError("Use recorded-award simulation for plans that depend on collection timing, fulfillment, CRM or clearance evidence.");
  }
  if (!input.calcMethod.startsWith("fixed_") && input.rate > 100) throw new BadRequestError("Percentage rates cannot exceed 100%.");
  if (policy.monthlyLimit !== undefined && !input.from.endsWith("-01")) throw new BadRequestError("Start on the first of a month to include all earnings subject to its cap.");
  return db.transaction(async (tx) => {
    const timezone = await getBusinessTimezone(tx, businessId);
    type Line = { id: number; invoiceId: number; locationId: number | null; month: string; userId: number; share: number;
      overridden: boolean; invoiceRevenue: string; quantity: number; kept: string; revenue: string | null; cost: string | null };
    const { rows } = await tx.execute<Line>(sql`
      WITH invoices AS MATERIALIZED (
        SELECT s.*,to_char(s.purchase_date AT TIME ZONE 'UTC' AT TIME ZONE ${timezone},'YYYY-MM') AS month
        FROM sales s WHERE s.business_id=${businessId} AND s.status IN ('completed','refunded')
          AND s.purchase_date >= ((${input.from}::date::timestamp AT TIME ZONE ${timezone}) AT TIME ZONE 'UTC')
          AND s.purchase_date < (((${input.to}::date+1)::timestamp AT TIME ZONE ${timezone}) AT TIME ZONE 'UTC')
          ${policy.locationId == null ? sql`` : sql`AND s.location_id=${policy.locationId}`}
          ${policy.channel ? sql`AND s.channel=${policy.channel}` : sql``}
          ${policy.customerGroupId == null ? sql`` : sql`AND s.customer_group_id=${policy.customerGroupId}`}
          ${policy.deferUntilPaid ? sql`AND s.payment_status='paid' AND NOT EXISTS (SELECT 1 FROM receivable_write_offs w
            WHERE w.business_id=s.business_id AND w.sale_id=s.id AND w.reversal_journal_id IS NULL)` : sql``}
      ), lines AS MATERIALIZED (
        SELECT i.*, greatest(0,i.quantity-coalesce(refunds.quantity,0)) AS kept,
          bool_or(i.commission_user_id IS NOT NULL) OVER (PARTITION BY i.sale_id) AS overridden
        FROM invoices s JOIN sale_items i ON i.business_id=s.business_id AND i.sale_id=s.id
        LEFT JOIN LATERAL (SELECT sum(r.quantity) AS quantity FROM sale_refund_items r
          WHERE r.business_id=i.business_id AND r.sale_item_id=i.id) refunds ON true
      ), invoice_totals AS (
        SELECT sale_id,sum(commission_revenue*kept/nullif(quantity,0)) AS revenue FROM lines GROUP BY sale_id
      )
      SELECT i.id,s.id AS "invoiceId",s.location_id AS "locationId",s.month, staff."userId", staff."shareBps" AS share,
        i.overridden,coalesce(t.revenue,0)::text AS "invoiceRevenue", i.quantity, i.kept::text, i.commission_revenue::text AS revenue,
        i.commission_cost::text AS cost
      FROM invoices s JOIN lines i ON i.sale_id=s.id JOIN invoice_totals t ON t.sale_id=s.id
      JOIN product_variants v ON v.business_id=s.business_id AND v.id=i.variant_id
      JOIN products p ON p.business_id=s.business_id AND p.id=v.product_id
      CROSS JOIN LATERAL jsonb_to_recordset(CASE WHEN i.commission_user_id IS NOT NULL THEN
        jsonb_build_array(jsonb_build_object('userId',i.commission_user_id,'shareBps',10000))
        ELSE coalesce(s.commission_attribution, CASE WHEN s.salesperson_user_id IS NOT NULL THEN
          jsonb_build_array(jsonb_build_object('userId',s.salesperson_user_id,'shareBps',10000)) ELSE '[]'::jsonb END) END)
        staff("userId" integer,"shareBps" integer)
      WHERE i.kept>0
        ${input.userId == null ? sql`` : sql`AND staff."userId"=${input.userId}`}
        ${policy.memberUserIds?.length ? sql`AND staff."userId" = ANY(ARRAY[${sql.join(policy.memberUserIds.map((id) => sql`${id}`), sql`, `)}]::int[])` : sql``}
        ${policy.variantId == null ? sql`` : sql`AND i.variant_id=${policy.variantId}`}
        ${input.productId == null ? sql`` : sql`AND p.id=${input.productId}`}
        ${input.categoryId == null ? sql`` : sql`AND p.category_id=${input.categoryId}`}
        ${policy.brandId == null ? sql`` : sql`AND p.brand_id=${policy.brandId}`}
      ORDER BY s.purchase_date,s.id,staff."userId",i.id LIMIT 50001
    `);
    if (rows.length > 50000) throw new BadRequestError("Select a shorter period or narrower eligibility for this simulation.");
    const groups = new Map<string, Line[]>();
    for (const row of rows) {
      const key = `${row.invoiceId}:${row.userId}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const recordedRows = await tx.execute<{ invoiceId: number; userId: number; locationId: number | null; amount: string }>(sql`
      SELECT s.id AS "invoiceId",e.salesperson_user_id AS "userId", s.location_id AS "locationId", sum(e.amount)::text AS amount
      FROM commission_entries e JOIN sales s ON s.business_id=e.business_id AND s.id=e.sale_id
      WHERE e.business_id=${businessId} AND e.status <> 'calculated' AND (e.status<>'reversed' OR (e.amount<0 AND NOT EXISTS (
        SELECT 1 FROM commission_entries root WHERE root.business_id=e.business_id AND root.id=e.original_entry_id AND root.status='calculated'
      )))
        AND s.purchase_date >= ((${input.from}::date::timestamp AT TIME ZONE ${timezone}) AT TIME ZONE 'UTC')
        AND s.purchase_date < (((${input.to}::date+1)::timestamp AT TIME ZONE ${timezone}) AT TIME ZONE 'UTC')
        AND s.id = ANY(ARRAY[${sql.join([...new Set(rows.map((row) => row.invoiceId))].map((id) => sql`${id}`), sql`, `)}]::int[])
      GROUP BY s.id,e.salesperson_user_id,s.location_id
    `);
    const summary = new Map<string, { userId: number; locationId: number | null; recorded: bigint; projected: bigint }>();
    for (const row of recordedRows.rows) {
      if (!groups.has(`${row.invoiceId}:${row.userId}`)) continue;
      const key = `${row.userId}:${row.locationId}`;
      const aggregate = summary.get(key) ?? { userId: row.userId, locationId: row.locationId, recorded: 0n, projected: 0n };
      aggregate.recorded += minor(row.amount);
      summary.set(key, aggregate);
    }
    const monthly = new Map<string, bigint>();
    const cumulative = new Map<number, number>();
    let grossProfit = 0n;
    let revenue = 0n;
    let missing = 0;
    let grossIncomplete = false;
    for (const group of groups.values()) {
      const first = group[0]!;
      const costRequired = input.calcMethod === "percentage_of_profit" || policy.minMarginPercent !== undefined;
      if (group.some((line) => line.revenue === null || (costRequired && line.cost === null))) { missing++; continue; }
      const lines: CommissionLineBasis[] = group.map((line) => ({ saleItemId: line.id, quantity: Number(line.kept),
        revenue: formatMinor(fractionOf(minor(line.revenue!), Number(line.kept), line.quantity)),
        cost: line.cost === null ? null : formatMinor(fractionOf(minor(line.cost), Number(line.kept), line.quantity)),
        ...(line.overridden ? { shareBps: line.share } : {}) }));
      const share = first.overridden ? Number(ratio(lines.reduce((sum, line) => sum + minor(line.revenue) * BigInt(line.shareBps!), 0n), minor(first.invoiceRevenue))) : first.share;
      const previous = first.overridden ? 0 : cumulative.get(first.invoiceId) ?? 0;
      if (!first.overridden) cumulative.set(first.invoiceId, previous + share);
      let amount = computeCommission(input.calcMethod, input.rate, lines, share, policy, previous).amount;
      if (policy.monthlyLimit !== undefined) {
        const key = `${first.userId}:${first.month}`;
        const used = monthly.get(key) ?? 0n;
        const remaining = minor(policy.monthlyLimit) - used;
        amount = remaining <= 0n ? 0n : remaining < amount ? remaining : amount;
        monthly.set(key, used + amount);
      }
      const key = `${first.userId}:${first.locationId}`;
      const row = summary.get(key) ?? { userId: first.userId, locationId: first.locationId, recorded: 0n, projected: 0n };
      row.projected += amount;
      summary.set(key, row);
      for (const line of lines) {
        const weight = BigInt(line.shareBps ?? share);
        revenue += ratio(minor(line.revenue) * weight, 10_000n);
        if (line.cost === null) grossIncomplete = true;
        else grossProfit += ratio((minor(line.revenue) - minor(line.cost)) * weight, 10_000n);
      }
    }
    const projected = [...summary.values()].reduce((sum, row) => sum + row.projected, 0n);
    const recorded = [...summary.values()].reduce((sum, row) => sum + row.recorded, 0n);
    return { covered: groups.size - missing, missing, recorded: formatMinor(recorded), projected: formatMinor(projected),
      difference: formatMinor(projected - recorded), revenue: formatMinor(revenue), grossAfterCommission: grossIncomplete ? null : formatMinor(grossProfit - projected),
      breakdown: [...summary.values()].map((row) => ({ ...row, recorded: formatMinor(row.recorded),
        projected: formatMinor(row.projected), difference: formatMinor(row.projected - row.recorded) })) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function simulateHistoricalCommissionRate(
  businessId: number, ruleId: number, input: { from: string; to: string; rate: number },
) {
  return db.transaction(async (tx) => {
    const [rule] = await tx.select().from(commissionRules).where(and(
      eq(commissionRules.businessId, businessId), eq(commissionRules.id, ruleId),
    ));
    if (!rule) throw new NotFoundError("Commission rule not found.");
    if (rule.policy.includeFulfillmentCosts) throw new BadRequestError("Fulfillment-cost awards are reconciled against each order's confirmed costs.");
    if (!rule.calcMethod.startsWith("fixed_") && input.rate > 100) throw new BadRequestError("Percentage rates cannot exceed 100%.");
    if (rule.policy.monthlyLimit !== undefined && !input.from.endsWith("-01")) {
      throw new BadRequestError("Begin on the first of a month to include all earnings that use its cap.");
    }
    const timezone = await getBusinessTimezone(tx, businessId);
    const fields = {
      saleId: commissionEntries.saleId, userId: commissionEntries.salespersonUserId, ruleId: commissionEntries.ruleId,
      base: commissionEntries.baseAmount, amount: commissionEntries.amount, evidence: commissionEntries.evidence,
      createdMonth: sql<string>`to_char(${commissionEntries.createdAt} AT TIME ZONE ${timezone}, 'YYYY-MM')`,
    };
    const rows = await tx.select(fields).from(commissionEntries).where(and(
      eq(commissionEntries.businessId, businessId),
      rule.policy.monthlyLimit === undefined ? eq(commissionEntries.ruleId, ruleId) : sql`EXISTS (
        SELECT 1 FROM commission_rules version WHERE version.business_id=${businessId}
          AND version.id=${commissionEntries.ruleId} AND coalesce(version.family_id,version.id)=${rule.familyId ?? rule.id}
      )`,
      isNull(commissionEntries.originalEntryId),
      isNull(commissionEntries.correctionOfEntryId), sql`${commissionEntries.amount} > 0`,
      sql`${commissionEntries.createdAt} >= (${input.from}::date::timestamp AT TIME ZONE ${timezone})
        AND ${commissionEntries.createdAt} < ((${input.to}::date + 1)::timestamp AT TIME ZONE ${timezone})`,
    )).orderBy(commissionEntries.id).limit(10_001);
    if (rows.length > 10_000) throw new BadRequestError("Select a shorter period for this plan.");

    const priorShares = new Map<string, number>();
    const monthly = new Map<string, bigint>();
    let recorded = 0n;
    let projected = 0n;
    let covered = 0;
    let missing = 0;
    for (const row of rows) {
      const evidence = row.evidence;
      const monthKey = `${row.userId}:${evidence?.earningMonth ?? row.createdMonth}`;
      const used = monthly.get(monthKey) ?? 0n;
      if (row.ruleId !== ruleId) {
        monthly.set(monthKey, used + minor(row.amount));
        continue;
      }
      if (!evidence || (rule.policy.source !== "due_collection" && evidence.lines.length === 0)) {
        if (rule.policy.monthlyLimit !== undefined) monthly.set(monthKey, used + minor(row.amount));
        missing++;
        continue;
      }
      const isCollection = rule.policy.source === "due_collection";
      const lines: CommissionLineBasis[] = isCollection
        ? [{ saleItemId: 0, quantity: 1, revenue: row.base.toFixed(2), cost: null }] : evidence.lines;
      const allocationKey = isCollection || lines.some((line) => line.shareBps !== undefined)
        ? null : `${row.saleId}:${lines.map((line) => line.saleItemId).join(",")}`;
      const previous = allocationKey === null ? 0 : priorShares.get(allocationKey) ?? 0;
      if (allocationKey !== null) priorShares.set(allocationKey, previous + evidence.shareBps);
      const method = rule.calcMethod as CommissionMethod;
      const award = computeCommission(method, input.rate, lines, evidence.shareBps, rule.policy, previous).amount;
      let projectedAward = award;
      if (rule.policy.clearanceActionId !== undefined &&
          award > computeCommission("percentage_of_profit", 100, lines, evidence.shareBps).amount) projectedAward = 0n;
      if (rule.policy.monthlyLimit !== undefined) {
        const remaining = minor(rule.policy.monthlyLimit) - used;
        projectedAward = remaining <= 0n ? 0n : remaining < projectedAward ? remaining : projectedAward;
        monthly.set(monthKey, used + projectedAward);
      }
      recorded += minor(row.amount);
      projected += projectedAward;
      covered++;
    }
    return { covered, missing, recorded: formatMinor(recorded), projected: formatMinor(projected),
      difference: formatMinor(projected - recorded) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
