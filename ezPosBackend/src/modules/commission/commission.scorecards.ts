import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { commissionScorecardPolicies, commissionScorecardSnapshots } from "../../db/schema/commission.js";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { getSalespersonPerformance, getTargetAchievements } from "./commission.service.js";

const weight = z.number().int().min(0).max(100);
export const scorecardPolicySchema = z.object({
  name: z.string().trim().min(1).max(120), jobTitle: z.string().trim().min(1).max(120).nullable().default(null),
  weights: z.object({ revenue: weight, margin: weight, targets: weight, salesQuality: weight })
    .refine((weights) => Object.values(weights).reduce((sum, value) => sum + value, 0) === 100, "Weights must total 100."),
  minimumTransactions: z.number().int().min(1).max(10_000), revenueBenchmark: z.number().positive().max(999_999_999).multipleOf(0.01),
  marginBenchmark: z.number().positive().max(100).multipleOf(0.01),
});
type Policy = z.output<typeof scorecardPolicySchema>;

export function scoreEmployeePerformance(weights: Policy["weights"], values: Record<keyof Policy["weights"], number | null>) {
  let weighted = 0;
  let availableWeight = 0;
  const metrics = (Object.keys(weights) as (keyof typeof weights)[]).flatMap((key) => {
    if (!weights[key]) return [];
    const value = values[key];
    const score = value === null ? null : roundMoney(Math.max(0, Math.min(100, value)));
    if (score !== null) {
      weighted += score * weights[key];
      availableWeight += weights[key];
    }
    return [{ key, weight: weights[key], score }];
  });
  return { score: availableWeight ? roundMoney(weighted / availableWeight) : null, availableWeight, metrics };
}

export function createScorecardPolicy(businessId: number, actorUserId: number, input: Policy) {
  return db.transaction(async (tx) => {
    const [policy] = await tx.insert(commissionScorecardPolicies).values({ ...input, businessId, createdBy: actorUserId }).returning();
    if (!policy) throw new Error("Could not save scorecard policy.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.scorecard_policy_created",
      entityType: "commission_scorecard", entityId: policy.id, afterState: policy });
    return policy;
  });
}

export async function listScorecards(businessId: number) {
  const [policies, snapshots] = await Promise.all([
    db.select().from(commissionScorecardPolicies).where(eq(commissionScorecardPolicies.businessId, businessId))
      .orderBy(desc(commissionScorecardPolicies.id)).limit(100),
    db.select().from(commissionScorecardSnapshots).where(eq(commissionScorecardSnapshots.businessId, businessId))
      .orderBy(desc(commissionScorecardSnapshots.id)).limit(20),
  ]);
  return { policies, snapshots };
}

export async function snapshotScorecard(businessId: number, actorUserId: number, policyId: number, from: string, to: string) {
  if (to >= await todayForBusiness(db, businessId)) throw new BadRequestError("Choose a completed evaluation period.");
  const key = and(eq(commissionScorecardSnapshots.businessId, businessId), eq(commissionScorecardSnapshots.policyId, policyId),
    eq(commissionScorecardSnapshots.startOn, from), eq(commissionScorecardSnapshots.endOn, to));
  const [existing] = await db.select().from(commissionScorecardSnapshots).where(key);
  if (existing) return existing;
  const [policy] = await db.select().from(commissionScorecardPolicies).where(and(eq(commissionScorecardPolicies.businessId, businessId),
    eq(commissionScorecardPolicies.id, policyId)));
  if (!policy) throw new NotFoundError("Scorecard policy not found.");
  const [performance, targets, employees] = await Promise.all([
    getSalespersonPerformance(businessId, null, from, to, undefined, true, null),
    getTargetAchievements(businessId, null),
    db.execute<{ userId: number; name: string }>(sql`SELECT u.id AS "userId",u.full_name AS name FROM business_memberships member
      JOIN users u ON u.id=member.user_id WHERE member.business_id=${businessId} AND member.status='active' AND u.is_active
        AND (${policy.jobTitle === null ? sql`true` : sql`EXISTS (SELECT 1 FROM employees e WHERE e.business_id=member.business_id
          AND e.user_id=u.id AND e.designation=${policy.jobTitle} AND e.employment_status='active')`})
      ORDER BY u.id LIMIT 1001`),
  ]);
  if (employees.rows.length > 1000) throw new BadRequestError("Choose a more specific job title to evaluate up to 1,000 employees.");
  const byUser = new Map(performance.map((row) => [row.userId, row]));
  const results = employees.rows.map((employee) => {
    const row = byUser.get(employee.userId);
    const transactions = Number(row?.salesCount ?? 0);
    const enough = row !== undefined && transactions >= policy.minimumTransactions;
    const revenue = Number(row?.netSales ?? 0);
    const gross = row?.grossProfit == null ? null : Number(row.grossProfit);
    const scores = targets.filter((target) => target.userId === employee.userId && target.periodStart === from && target.periodEnd === to
      && target.achievementPercent !== null && !target.scope.branchWide && !target.scope.memberUserIds);
    return { ...employee, transactions, sufficientSample: enough, ...scoreEmployeePerformance(policy.weights, {
      revenue: enough ? (revenue / policy.revenueBenchmark) * 100 : null,
      margin: enough && gross !== null && revenue > 0 ? ((100 * gross / revenue) / policy.marginBenchmark) * 100 : null,
      targets: enough && scores.length ? scores.reduce((sum, target) => sum + target.achievementPercent!, 0) / scores.length : null,
      salesQuality: enough ? (1 - Number(row.refundedSales) / transactions) * 100 : null,
    }) };
  });
  return db.transaction(async (tx) => {
    const [snapshot] = await tx.insert(commissionScorecardSnapshots).values({ businessId, policyId, startOn: from, endOn: to,
      results, createdBy: actorUserId }).onConflictDoNothing().returning();
    if (!snapshot) {
      const [raced] = await tx.select().from(commissionScorecardSnapshots).where(key);
      return raced;
    }
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.scorecard_snapshotted",
      entityType: "commission_scorecard", entityId: snapshot.id, afterState: { from, to, employeeCount: results.length } });
    return snapshot;
  });
}
