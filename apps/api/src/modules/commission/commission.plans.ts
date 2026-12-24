import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { commissionPlans, commissionPlanVersions, commissionRules, commissionTeamRosters, commissionTeams,
  type CommissionPlanConfiguration } from "../../db/schema/commission.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { validateRule, type CommissionMethod } from "./commission.service.js";

const id = z.number().int().positive().max(2_147_483_647);
const ids = (maximum: number) => z.array(id).max(maximum).refine((values) => new Set(values).size === values.length, "Choose each record once.");
export const commissionPlanDraft = z.object({
  effectiveOn: z.iso.date(), operation: z.enum(["active", "paused", "archived"]).default("active"),
  sourceRuleIds: ids(20).default([]), memberUserIds: ids(200).default([]), teamId: id.nullable().default(null),
}).superRefine((input, ctx) => {
  if (input.operation === "active" && (!input.sourceRuleIds.length || (input.memberUserIds.length > 0) === (input.teamId !== null))) {
    ctx.addIssue({ code: "custom", message: "Choose at least one rule and either employees or a named team." });
  }
  if (input.operation !== "active" && (input.sourceRuleIds.length || input.memberUserIds.length || input.teamId !== null)) {
    ctx.addIssue({ code: "custom", message: "A pause or archive needs only an effective date." });
  }
});
export const commissionPlanName = z.object({ name: z.string().trim().min(1).max(120) });

async function planForUpdate(tx: Tx, businessId: number, planId: number) {
  const [plan] = await tx.select().from(commissionPlans).where(and(eq(commissionPlans.businessId, businessId), eq(commissionPlans.id, planId))).for("update");
  if (!plan) throw new NotFoundError("Commission plan not found.");
  return plan;
}

export function listCommissionPlans(businessId: number) {
  return db.select().from(commissionPlans).where(eq(commissionPlans.businessId, businessId)).orderBy(commissionPlans.name).limit(200);
}

export async function listCommissionPlanVersions(businessId: number, planId: number, authoring: boolean) {
  const [plan] = await db.select({ id: commissionPlans.id }).from(commissionPlans)
    .where(and(eq(commissionPlans.businessId, businessId), eq(commissionPlans.id, planId)));
  if (!plan) throw new NotFoundError("Commission plan not found.");
  return db.select().from(commissionPlanVersions).where(and(eq(commissionPlanVersions.businessId, businessId),
    eq(commissionPlanVersions.planId, planId), authoring ? undefined : eq(commissionPlanVersions.state, "in_review")))
    .orderBy(desc(commissionPlanVersions.id)).limit(50);
}

export function createCommissionPlan(businessId: number, actorUserId: number, name: string) {
  return db.transaction(async (tx) => {
    const [plan] = await tx.insert(commissionPlans).values({ businessId, name }).onConflictDoNothing().returning();
    if (!plan) throw new ConflictError("A commission plan already uses that name.");
    await recordAuditInTx(tx, { businessId, actorUserId, entityType: "commission_plan", entityId: plan.id,
      action: "commission.reusable_plan_created", afterState: plan });
    return plan;
  });
}

async function verifyMembers(tx: Tx, businessId: number, userIds: number[]) {
  if (!userIds.length || userIds.length > 200) throw new BadRequestError("Assign between 1 and 200 eligible employees.");
  const rows = await tx.select({ id: businessMemberships.userId }).from(businessMemberships).where(and(
    eq(businessMemberships.businessId, businessId), eq(businessMemberships.status, "active"),
    eq(businessMemberships.commissionEligible, true), inArray(businessMemberships.userId, userIds),
  ));
  if (rows.length !== userIds.length) throw new BadRequestError("All plan assignees must be eligible employees of this business.");
}

async function effectiveMembers(tx: Tx, businessId: number, configuration: CommissionPlanConfiguration, day: string) {
  if (configuration.teamId === null) return configuration.memberUserIds;
  const [roster] = await tx.select({ members: commissionTeamRosters.members }).from(commissionTeamRosters).where(and(
    eq(commissionTeamRosters.businessId, businessId), eq(commissionTeamRosters.teamId, configuration.teamId),
    lte(commissionTeamRosters.effectiveOn, day),
  )).orderBy(desc(commissionTeamRosters.effectiveOn)).limit(1);
  return roster?.members.map((member) => member.userId) ?? [];
}

export function saveCommissionPlanDraft(businessId: number, actorUserId: number, planId: number, input: z.infer<typeof commissionPlanDraft>) {
  return db.transaction(async (tx) => {
    const plan = await planForUpdate(tx, businessId, planId);
    const [latest] = await tx.select().from(commissionPlanVersions).where(eq(commissionPlanVersions.planId, planId))
      .orderBy(desc(commissionPlanVersions.id)).limit(1);
    if (latest?.state === "in_review") throw new ConflictError("Return the current version to draft before editing.");
    if (latest?.state === "published" && latest.configuration.operation === "archived") throw new ConflictError("This commission plan is archived.");
    if (input.effectiveOn < await todayForBusiness(tx, businessId)) throw new BadRequestError("Use a current or future effective date.");
    if (latest?.state === "published" && input.effectiveOn <= latest.effectiveOn) throw new ConflictError("Choose a date after the prior published version.");
    const templates = input.sourceRuleIds.length ? await tx.select().from(commissionRules)
      .where(and(eq(commissionRules.businessId, businessId), inArray(commissionRules.id, input.sourceRuleIds))) : [];
    if (templates.length !== input.sourceRuleIds.length) throw new BadRequestError("Choose rules belonging to this business.");
    const byId = new Map(templates.map((template) => [template.id, template]));
    const rules = input.sourceRuleIds.map((ruleId) => {
      const { name, calcMethod, rate, categoryId, productId, policy, familyId } = byId.get(ruleId)!;
      const { memberUserIds: _, ...scopedPolicy } = policy;
      return { slot: policy.planSlot ?? familyId ?? ruleId, name, calcMethod, rate, categoryId, productId, policy: scopedPolicy };
    });
    if (new Set(rules.map((rule) => rule.slot)).size !== rules.length) throw new BadRequestError("Choose one version per source rule.");
    const configuration = { rules, operation: input.operation, memberUserIds: input.memberUserIds, teamId: input.teamId };
    if (input.teamId !== null) {
      const [team] = await tx.select({ id: commissionTeams.id }).from(commissionTeams)
        .where(and(eq(commissionTeams.id, input.teamId), eq(commissionTeams.businessId, businessId)));
      if (!team) throw new BadRequestError("Choose a team belonging to this business.");
    }
    if (input.operation === "active") {
      configuration.memberUserIds = (await effectiveMembers(tx, businessId, configuration, input.effectiveOn)).sort((a,b) => a-b);
      await verifyMembers(tx, businessId, configuration.memberUserIds);
    }
    const values = { effectiveOn: input.effectiveOn, configuration, authoredBy: actorUserId };
    const [version] = latest?.state === "draft"
      ? await tx.update(commissionPlanVersions).set(values).where(eq(commissionPlanVersions.id, latest.id)).returning()
      : await tx.insert(commissionPlanVersions).values({ businessId, planId, ...values }).returning();
    if (!version) throw new Error("Commission plan draft could not be saved.");
    await recordAuditInTx(tx, { businessId, actorUserId, entityType: "commission_plan", entityId: plan.id,
      action: "commission.reusable_plan_drafted", beforeState: latest ?? null, afterState: version });
    return version;
  });
}

export function transitionCommissionPlan(businessId: number, actorUserId: number, planId: number, versionId: number,
  action: "submit" | "return" | "publish") {
  return db.transaction(async (tx) => {
    await planForUpdate(tx, businessId, planId);
    const [version] = await tx.select().from(commissionPlanVersions)
      .where(and(eq(commissionPlanVersions.planId, planId), eq(commissionPlanVersions.id, versionId)));
    if (!version) throw new NotFoundError("Commission plan version not found.");
    if (version.state !== (action === "submit" ? "draft" : "in_review")) throw new ConflictError("This commission plan cannot make that transition.");
    const changes: Partial<typeof commissionPlanVersions.$inferInsert> = { state: action === "submit" ? "in_review" : "draft" };
    if (action === "publish") {
      if (version.authoredBy === actorUserId) throw new ForbiddenError("Another authorized reviewer must publish this plan.");
      if (version.effectiveOn < await todayForBusiness(tx, businessId)) throw new ConflictError("Return the plan to draft and select a current or future effective date.");
      const [previous] = await tx.select().from(commissionPlanVersions).where(and(eq(commissionPlanVersions.planId, planId),
        eq(commissionPlanVersions.state, "published"))).orderBy(desc(commissionPlanVersions.id)).limit(1);
      const configuration = version.configuration;
      const members = configuration.memberUserIds;
      if (configuration.operation === "active") {
        const effective = (await effectiveMembers(tx, businessId, configuration, version.effectiveOn)).sort((a,b) => a-b);
        if (JSON.stringify(effective) !== JSON.stringify(members)) throw new ConflictError("The team roster changed. Return this plan to draft and resubmit it.");
        await verifyMembers(tx, businessId, members);
      }
      if (!previous && configuration.operation !== "active") throw new ConflictError("Publish an active version before pausing or archiving a plan.");
      const oldIds = previous?.ruleIds ?? [];
      const previousRules = oldIds.length ? await tx.select().from(commissionRules)
        .where(and(eq(commissionRules.businessId, businessId), eq(commissionRules.planId, planId), inArray(commissionRules.id, oldIds))) : [];
      const oldBySlot = new Map(previousRules.map((rule) => [rule.policy.planSlot!, rule]));
      const nextBySlot = new Map(configuration.rules.map((rule) => [rule.slot, rule]));
      const ruleIds: number[] = [];
      for (const slot of new Set([...nextBySlot.keys(), ...oldBySlot.keys()])) {
        const old = oldBySlot.get(slot);
        const next = nextBySlot.get(slot);
        const source = next ?? old;
        if (!source) throw new Error("Prior commission plan rule missing.");
        const policy = next ? { ...next.policy, planSlot: slot, memberUserIds: members } : source.policy;
        const rule = { name: source.name, calcMethod: source.calcMethod as CommissionMethod, rate: source.rate,
          policy, productId: source.productId, categoryId: source.categoryId };
        if (next) await validateRule(tx, businessId, rule);
        const [saved] = await tx.insert(commissionRules).values({ ...rule, businessId, planId, isActive: Boolean(next),
          authoredBy: version.authoredBy, effectiveOn: version.effectiveOn, reviewState: "published",
          previousRuleId: old?.id ?? null, familyId: old?.familyId ?? old?.id ?? null }).returning({ id: commissionRules.id });
        if (!saved) throw new Error("Commission plan rule could not be published.");
        ruleIds.push(saved.id);
      }
      Object.assign(changes, { state: "published", publishedAt: new Date(), publishedBy: actorUserId, ruleIds,
        configuration: { ...configuration, memberUserIds: members } });
    }
    const [updated] = await tx.update(commissionPlanVersions).set(changes).where(eq(commissionPlanVersions.id, versionId)).returning();
    await recordAuditInTx(tx, { businessId, actorUserId, entityType: "commission_plan", entityId: planId,
      action: `commission.reusable_plan_${action}`, beforeState: version, afterState: updated ?? null });
    return updated;
  });
}
