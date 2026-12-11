import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { commissionEntries, commissionIncentives } from "../../db/schema/commission.js";
import { recordAuditInTx } from "../../services/audit.js";
import { getBusinessTimezone, todayForBusiness, type DbOrTx } from "../../services/ledger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { formatMinor } from "../../utils/money.js";
import { minor, ratio } from "./commission.calculations.js";
import { attributedSales } from "./commission.service.js";
import { commissionBalanceInTx, reduceCommissionLiability } from "./commission.finance.js";
import { requireCommissionTeam } from "./commission.teams.js";

const money = z.number().min(0).max(999_999_999).multipleOf(0.01);
const id = z.number().int().positive().max(2_147_483_647);
export const incentiveSchema = z.object({
  name: z.string().trim().min(1).max(120),
  startOn: z.iso.date(), endOn: z.iso.date(), memberUserIds: z.array(id).max(100).default([]),
  teamId: id.nullable().default(null),
  distribution: z.enum(["contribution", "roster_days", "weighted_days"]).default("contribution"),
  recipientUserId: id.nullable().default(null),
  target: money, bonus: money, tierMode: z.enum(["progressive", "all_units"]),
  metric: z.enum(["revenue", "gross_profit", "quantity", "transactions", "collections"]).default("revenue"),
  tiers: z.array(z.object({ threshold: money, rate: z.number().min(0).max(100).multipleOf(0.0001) })).max(20),
}).superRefine((input, ctx) => {
  if (input.startOn > input.endOn || Date.parse(input.endOn) - Date.parse(input.startOn) > 366 * 86400000) {
    ctx.addIssue({ code: "custom", message: "Select an incentive period of up to one year." });
  }
  if (new Set(input.memberUserIds).size !== input.memberUserIds.length) {
    ctx.addIssue({ code: "custom", message: "Select each participant once." });
  }
  if ((input.teamId === null) === (input.memberUserIds.length === 0)) {
    ctx.addIssue({ code: "custom", message: "Select either a named team or individual participants." });
  }
  if (input.distribution !== "contribution" && (input.teamId === null || input.recipientUserId !== null)) {
    ctx.addIssue({ code: "custom", message: "Roster proration requires a named team and no separate recipient." });
  }
  if (input.tiers.some((tier, index) => index > 0 && input.tiers[index - 1]!.threshold >= tier.threshold)) {
    ctx.addIssue({ code: "custom", message: "Tier thresholds must increase." });
  }
  if (input.bonus > 0 && input.target <= 0) {
    ctx.addIssue({ code: "custom", message: "A fixed bonus requires a positive sales target." });
  }
});
type Incentive = z.infer<typeof incentiveSchema>;

async function ensureMembers(tx: DbOrTx, businessId: number, { memberUserIds, recipientUserId, teamId }: Incentive) {
  if (teamId !== null) await requireCommissionTeam(tx, businessId, teamId);
  const ids = [...new Set(recipientUserId === null ? memberUserIds : [...memberUserIds, recipientUserId])];
  if (!ids.length) return;
  const members = await tx.select({ userId: businessMemberships.userId }).from(businessMemberships).where(and(
    eq(businessMemberships.businessId, businessId), inArray(businessMemberships.userId, ids),
  ));
  if (members.length !== ids.length) throw new BadRequestError("Every participant and recipient must belong to this business.");
}

export function calculateTierAmount(total: bigint, mode: Incentive["tierMode"], tiers: Incentive["tiers"], fixedPerUnit = false) {
  const rate = (value: number) => BigInt(Math.round(value * 10_000));
  const divisor = fixedPerUnit ? 10_000n : 1_000_000n;
  if (mode === "all_units") {
    const achieved = tiers.findLast((tier) => minor(tier.threshold) <= total);
    return achieved ? ratio(total * rate(achieved.rate), divisor) : 0n;
  }
  let numerator = 0n;
  for (const [index, tier] of tiers.entries()) {
    const lower = minor(tier.threshold), next = tiers[index + 1];
    if (lower >= total) break;
    const upper = next && minor(next.threshold) < total ? minor(next.threshold) : total;
    numerator += (upper - lower) * rate(tier.rate);
  }
  return ratio(numerator, divisor);
}

async function evaluate(tx: DbOrTx, businessId: number, input: Incentive) {
  const metric = {
    revenue: sql`sum(revenue * share)`,
    gross_profit: sql`CASE WHEN bool_and(gross_profit IS NOT NULL) THEN greatest(0,sum(gross_profit * share)) END`,
    quantity: sql`sum(units * share)`,
    transactions: sql`count(*) filter(where revenue > 0)`,
  };
  type Participant = { userId: number; anchor: number; revenue: string; grossProfit: string | null; measured: string | null };
  const timezone = input.metric === "collections" ? await getBusinessTimezone(tx, businessId) : null;
  const collectionDay = sql`(audit.created_at AT TIME ZONE ${timezone})::date`;
  const windows = sql`
    SELECT r.effective_on, lead(r.effective_on) OVER (ORDER BY r.effective_on) AS next_on, r.members
    FROM commission_team_rosters r WHERE r.business_id=${businessId} AND r.team_id=${input.teamId}`;
  const eligible = (actor: ReturnType<typeof sql>, day: ReturnType<typeof sql>) => input.teamId === null
    ? inArray(actor, input.memberUserIds)
    : sql`EXISTS (SELECT 1 FROM (${windows}) roster
      CROSS JOIN LATERAL jsonb_to_recordset(roster.members) AS member("userId" int)
      WHERE member."userId"=${actor} AND ${day} >= roster.effective_on
        AND (roster.next_on IS NULL OR ${day} < roster.next_on))`;
  const { rows } = await tx.execute<Participant>(input.metric === "collections" ? sql`
    SELECT audit.actor_user_id AS "userId", min(p.sale_id) AS anchor, '0' AS revenue, NULL AS "grossProfit",
      round(sum(p.amount), 2)::text AS measured
    FROM audit_log audit JOIN sale_payments p ON p.business_id=audit.business_id AND p.id=audit.entity_id
    JOIN sales invoice ON invoice.business_id=p.business_id AND invoice.id=p.sale_id
    WHERE audit.business_id=${businessId} AND audit.action='sale.due_payment_recorded' AND audit.entity_type='sale_payment'
      AND invoice.status IN ('completed','refunded') AND ${eligible(sql`audit.actor_user_id`, collectionDay)}
      AND ${collectionDay} BETWEEN ${input.startOn}::date AND ${input.endOn}::date
    GROUP BY audit.actor_user_id ORDER BY audit.actor_user_id
  ` : sql`
    ${attributedSales(businessId, null, input.startOn, input.endOn)}
    SELECT user_id AS "userId", min(id) AS anchor, round(sum(revenue * share), 2)::text AS revenue,
      round(${metric[input.metric]},2)::text AS measured,
      CASE WHEN bool_and(gross_profit IS NOT NULL) THEN round(sum(gross_profit * share),2)::text END AS "grossProfit"
    FROM attributed WHERE ${eligible(sql`attributed.user_id`, sql`attributed.local_day`)} GROUP BY user_id ORDER BY user_id`);
  const total = rows.reduce((sum, row) => sum + minor(row.measured ?? "0"), 0n);
  const complete = rows.every((row) => row.measured !== null);
  const achieved = complete && input.target > 0 && total >= minor(input.target);
  const tierAmount = complete ? calculateTierAmount(total, input.tierMode, input.tiers,
    input.metric === "quantity" || input.metric === "transactions") : 0n;
  const bonus = achieved ? minor(input.bonus) : 0n;
  const payout = tierAmount + bonus;
  const grossProfit = rows.length > 0 && rows.every((row) => row.grossProfit !== null)
    ? rows.reduce((sum, row) => sum + minor(row.grossProfit!), 0n) : null;
  let recipients = rows.map((row) => ({ userId: row.userId, saleId: row.anchor, weight: minor(row.measured ?? "0") }));
  if (input.distribution !== "contribution" && rows[0]) {
    const { rows: rosterWeights } = await tx.execute<{ userId: number; weight: string }>(sql`
      SELECT member."userId", sum((least(coalesce(roster.next_on - 1,${input.endOn}::date),${input.endOn}::date)
        - greatest(roster.effective_on,${input.startOn}::date) + 1)::bigint
        * ${input.distribution === "weighted_days" ? sql`member.weight` : sql`1`})::text AS weight
      FROM (${windows}) roster CROSS JOIN LATERAL jsonb_to_recordset(roster.members) AS member("userId" int, weight int)
      WHERE roster.effective_on <= ${input.endOn}::date AND (roster.next_on IS NULL OR roster.next_on > ${input.startOn}::date)
      GROUP BY member."userId" ORDER BY member."userId"`);
    const teamAnchor = rows[0].anchor;
    recipients = rosterWeights.map((member) => ({ userId: member.userId,
      saleId: rows.find((row) => row.userId === member.userId)?.anchor ?? teamAnchor, weight: BigInt(member.weight) }));
  }
  const totalWeight = recipients.reduce((sum, recipient) => sum + recipient.weight, 0n);
  let cumulativeWeight = 0n, distributed = 0n;
  const allocations = input.recipientUserId !== null && rows[0] ? [
    { userId: input.recipientUserId, saleId: rows[0].anchor, amount: formatMinor(payout) },
  ] : recipients.map((recipient) => {
    cumulativeWeight += recipient.weight;
    const next = ratio(cumulativeWeight * payout, totalWeight);
    const amount = next - distributed;
    distributed = next;
    return { userId: recipient.userId, saleId: recipient.saleId, amount: formatMinor(amount) };
  });
  return {
    revenue: formatMinor(rows.reduce((sum, row) => sum + minor(row.revenue), 0n)), metric: input.metric,
    measured: complete ? formatMinor(total) : null, tierAmount: formatMinor(tierAmount), bonus: formatMinor(bonus), payout: formatMinor(payout),
    grossProfit: grossProfit === null ? null : formatMinor(grossProfit),
    profitAfterIncentive: grossProfit === null ? null : formatMinor(grossProfit - payout),
    insight: grossProfit === null ? "Historical cost coverage is incomplete."
      : payout > grossProfit ? "The proposed payout exceeds measured gross profit." : null,
    achieved, participants: rows, allocations,
  };
}

export function previewIncentive(businessId: number, input: Incentive) {
  return db.transaction(async (tx) => {
    await ensureMembers(tx, businessId, input);
    return evaluate(tx, businessId, input);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function listIncentives(businessId: number) {
  return db.select().from(commissionIncentives).where(eq(commissionIncentives.businessId, businessId))
    .orderBy(commissionIncentives.endOn, commissionIncentives.id).limit(200);
}

export function createIncentive(businessId: number, actorUserId: number, input: Incentive) {
  return db.transaction(async (tx) => {
    await ensureMembers(tx, businessId, input);
    if (input.startOn < await todayForBusiness(tx, businessId)) {
      throw new BadRequestError("Historical periods are available for simulation only.");
    }
    const [row] = await tx.insert(commissionIncentives).values({ businessId, ...input }).returning();
    if (!row) throw new Error("Incentive insert returned no row.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.incentive_created",
      entityType: "commission_incentive", entityId: row.id, afterState: row });
    return row;
  });
}

export function reconcileIncentive(businessId: number, actorUserId: number, incentiveId: number) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(commissionIncentives).where(and(
      eq(commissionIncentives.businessId, businessId), eq(commissionIncentives.id, incentiveId),
    )).for("update");
    if (!row) throw new NotFoundError("Incentive not found.");
    if (row.endOn >= await todayForBusiness(tx, businessId)) throw new ConflictError("The incentive period is still open.");
    const result = await evaluate(tx, businessId, row);
    if (result.measured === null) throw new ConflictError("The current incentive period has incomplete cost evidence.");
    const prefix = `incentive:${incentiveId}:`;
    const grants = await tx.select().from(commissionEntries).where(and(
      eq(commissionEntries.businessId, businessId), sql`${commissionEntries.eventKey} like ${prefix + "%"} AND ${commissionEntries.amount} > 0`,
    )).orderBy(commissionEntries.id).for("update");
    const reductions = grants.length ? await tx.select().from(commissionEntries).where(and(
      eq(commissionEntries.businessId, businessId), inArray(commissionEntries.originalEntryId, grants.map((grant) => grant.id)),
      sql`${commissionEntries.adjustmentKey} like 'incentive:%'`,
    )) : [];
    const userIds = new Set([...grants.map((grant) => grant.salespersonUserId), ...result.allocations.map((allocation) => allocation.userId)]);
    let changes = 0;
    for (const userId of userIds) {
      const entitlement = result.allocations.find((allocation) => allocation.userId === userId);
      const awards = grants.filter((grant) => grant.salespersonUserId === userId);
      const netOf = (grant: typeof commissionEntries.$inferSelect) => minor(grant.amount) + reductions
        .filter((reduction) => reduction.originalEntryId === grant.id).reduce((sum, reduction) => sum + minor(reduction.amount), 0n);
      const posted = awards.reduce((sum, grant) => sum + netOf(grant), 0n);
      const delta = minor(entitlement?.amount ?? "0") - posted;
      if (delta > 0n && entitlement) {
        await tx.insert(commissionEntries).values({
          businessId, saleId: entitlement.saleId,
          eventKey: prefix + userId + (awards.length ? ":revision:" + awards.length : ""),
          salespersonUserId: userId, ruleId: 0, ruleNameSnapshot: row.name,
          calcMethod: "fixed_per_sale", rate: 0, baseAmount: Number(result.measured),
          amount: Number(formatMinor(delta)), reason: `Reconciled incentive #${incentiveId}`, status: "pending",
        });
        changes++;
      } else if (delta < 0n) {
        let remaining = -delta;
        for (const original of awards.toReversed()) {
          if (remaining <= 0n) break;
          const { net } = await commissionBalanceInTx(tx, original);
          if (net <= 0n) continue;
          const reduction = remaining < net ? remaining : net;
          const [adjustment] = await tx.insert(commissionEntries).values({
            businessId, saleId: original.saleId, salespersonUserId: userId, ruleId: original.ruleId,
            ruleNameSnapshot: original.ruleNameSnapshot, calcMethod: original.calcMethod, rate: original.rate,
            baseAmount: original.baseAmount, amount: -Number(formatMinor(reduction)), status: "reversed",
            originalEntryId: original.id, adjustmentKey: "incentive:" + reductions.length + ":" + changes,
            reason: `Incentive #${incentiveId} recalculated after a sale or payment changed`,
          }).returning();
          if (!adjustment) throw new Error("Incentive adjustment insert returned no row.");
          if (original.recognizedAmount !== null) await reduceCommissionLiability(tx, original, adjustment);
          remaining -= reduction;
          changes++;
        }
        if (remaining > 0n) throw new ConflictError("An existing adjustment must be reviewed before recalculating this incentive.");
      }
    }
    if (!changes && row.reconciledAt) return { incentiveId, ...result, alreadyReconciled: true };
    await tx.update(commissionIncentives).set({ reconciledAt: new Date() }).where(eq(commissionIncentives.id, row.id));
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.incentive_reconciled",
      entityType: "commission_incentive", entityId: row.id, afterState: { payout: result.payout, measured: result.measured, changes },
    });
    return { incentiveId, ...result, alreadyReconciled: false };
  }, { isolationLevel: "repeatable read" });
}
