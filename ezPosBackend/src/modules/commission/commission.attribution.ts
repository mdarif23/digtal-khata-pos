import { and, eq, inArray, sql } from "drizzle-orm";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { businesses } from "../../db/schema/businesses.js";
import { roles } from "../../db/schema/roles.js";
import { users } from "../../db/schema/users.js";
import { userLocationAssignments } from "../../db/schema/userLocationAssignments.js";
import type { DbOrTx } from "../../services/ledger.js";
import { BadRequestError } from "../../utils/handleError.js";

export type CommissionShare = { userId: number; shareBps: number };
export type CommissionAttribution = CommissionShare & { membershipId: number };

export async function getCommissionAttributionMode(tx: DbOrTx, businessId: number) {
  const [business] = await tx.select({ mode: businesses.commissionAttributionMode }).from(businesses)
    .where(eq(businesses.id, businessId));
  return business?.mode ?? "selected_optional";
}

export async function listEligibleSalespeople(tx: DbOrTx, businessId: number, locationId: number | null, userIds?: number[]) {
  return tx.select({
    membershipId: businessMemberships.id,
    userId: users.id,
    fullName: users.fullName,
  }).from(businessMemberships)
    .innerJoin(users, eq(users.id, businessMemberships.userId))
    .innerJoin(roles, eq(roles.id, businessMemberships.roleId))
    .where(and(
      eq(businessMemberships.businessId, businessId),
      eq(businessMemberships.status, "active"),
      eq(businessMemberships.commissionEligible, true),
      eq(users.isActive, true),
      userIds ? inArray(users.id, userIds) : undefined,
      locationId === null ? undefined : sql`(
        ${roles.slug} = 'owner' OR EXISTS (
          SELECT 1 FROM ${userLocationAssignments}
          WHERE ${userLocationAssignments.businessId} = ${businessId}
            AND ${userLocationAssignments.userId} = ${users.id}
            AND ${userLocationAssignments.locationId} = ${locationId}
        )
      )`,
    ))
    .orderBy(users.fullName, users.id);
}

export async function resolveCommissionAttribution(
  tx: DbOrTx,
  businessId: number,
  locationId: number | null,
  requested: CommissionShare[],
): Promise<CommissionAttribution[]> {
  if (!requested.length) return [];
  if (requested.length > 10
    || new Set(requested.map((share) => share.userId)).size !== requested.length
    || requested.some((share) => !Number.isInteger(share.shareBps) || share.shareBps < 1)
    || requested.reduce((sum, share) => sum + share.shareBps, 0) !== 10_000) {
    throw new BadRequestError("Commission shares must total 100% with one share per salesperson.");
  }
  const eligible = await listEligibleSalespeople(tx, businessId, locationId, requested.map((share) => share.userId));
  return requested.map((share) => {
    const member = eligible.find((row) => row.userId === share.userId);
    if (!member) throw new BadRequestError("Select a commission-eligible salesperson assigned to this location.");
    return { ...share, membershipId: member.membershipId };
  });
}
