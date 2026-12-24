import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { commissionTeamRosters, commissionTeams } from "../../db/schema/commission.js";
import { recordAuditInTx } from "../../services/audit.js";
import { todayForBusiness, type DbOrTx } from "../../services/ledger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";

const userId = z.number().int().positive().max(2_147_483_647);
export const rosterSchema = z.object({
  effectiveOn: z.iso.date(),
  members: z.array(z.object({ userId, weight: z.number().int().min(1).max(10_000).default(1) })).max(100),
}).refine(({ members }) => new Set(members.map((member) => member.userId)).size === members.length,
  "Select each team member once.");
export const teamSchema = z.object({ name: z.string().trim().min(1).max(120) });

export async function requireCommissionTeam(tx: DbOrTx, businessId: number, teamId: number, lock = false) {
  const query = tx.select().from(commissionTeams).where(and(eq(commissionTeams.businessId, businessId), eq(commissionTeams.id, teamId)));
  const [team] = await (lock ? query.for("update") : query);
  if (!team) throw new NotFoundError("Commission team not found.");
  return team;
}

export function listCommissionTeams(businessId: number) {
  return db.select().from(commissionTeams).where(eq(commissionTeams.businessId, businessId)).orderBy(commissionTeams.name).limit(200);
}

export function createCommissionTeam(businessId: number, actorUserId: number, input: z.infer<typeof teamSchema>) {
  return db.transaction(async (tx) => {
    const [team] = await tx.insert(commissionTeams).values({ businessId, ...input }).onConflictDoNothing().returning();
    if (!team) throw new ConflictError("A commission team already has this name.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.team_created", entityType: "commission_team",
      entityId: team.id, afterState: team });
    return team;
  });
}

export async function listCommissionRosters(businessId: number, teamId: number) {
  await requireCommissionTeam(db, businessId, teamId);
  return db.select().from(commissionTeamRosters).where(and(eq(commissionTeamRosters.businessId, businessId),
    eq(commissionTeamRosters.teamId, teamId))).orderBy(desc(commissionTeamRosters.effectiveOn)).limit(200);
}

export function scheduleCommissionRoster(businessId: number, actorUserId: number, teamId: number, input: z.infer<typeof rosterSchema>) {
  return db.transaction(async (tx) => {
    await requireCommissionTeam(tx, businessId, teamId, true);
    const today = await todayForBusiness(tx, businessId);
    const [latest] = await tx.select().from(commissionTeamRosters)
      .where(and(eq(commissionTeamRosters.teamId, teamId), eq(commissionTeamRosters.businessId, businessId)))
      .orderBy(desc(commissionTeamRosters.effectiveOn)).limit(1);
    if (input.effectiveOn < today || (latest && input.effectiveOn <= latest.effectiveOn) || (latest && input.effectiveOn === today)) {
      throw new ConflictError("Choose a date after the last roster and after today for existing teams.");
    }
    const memberIds = input.members.map((member) => member.userId);
    if (memberIds.length) {
      const matches = await tx.select({ userId: businessMemberships.userId }).from(businessMemberships).where(and(
        eq(businessMemberships.businessId, businessId), eq(businessMemberships.status, "active"), inArray(businessMemberships.userId, memberIds)));
      if (matches.length !== memberIds.length) throw new BadRequestError("Every roster member must be active in this business.");
    }
    const [roster] = await tx.insert(commissionTeamRosters).values({ businessId, teamId, ...input }).returning();
    if (!roster) throw new Error("Commission roster insert returned no row.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.team_roster_scheduled", entityType: "commission_team",
      entityId: teamId, beforeState: latest ?? null, afterState: roster });
    return roster;
  });
}
