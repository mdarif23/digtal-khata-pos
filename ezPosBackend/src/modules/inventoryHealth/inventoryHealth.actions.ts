import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryHealthActions, inventoryHealthActionEvents } from "../../db/schema/inventoryHealthActions.js";
import { users } from "../../db/schema/users.js";
import type { DbLike } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { previewPurchaseReturn } from "../purchaseReturn/purchaseReturn.preview.service.js";
import { actionKey, allowedActionStatuses, effectiveActionStatus, type ActionIdentity } from "./inventoryHealth.actionRules.js";
import { currentActionCandidates, type ActionCandidate } from "./inventoryHealth.candidates.js";
import type { ActionQuery, ChangeActionInput } from "./inventoryHealth.actionValidation.js";

type StoredAction = typeof inventoryHealthActions.$inferSelect;
type Access = { cost: boolean; purchase: boolean; manage: boolean; return: boolean };

function actionWhere(businessId: number, key: ActionIdentity) {
  return and(eq(inventoryHealthActions.businessId, businessId),
    eq(inventoryHealthActions.locationId, key.locationId), eq(inventoryHealthActions.variantId, key.variantId),
    eq(inventoryHealthActions.type, key.type), eq(inventoryHealthActions.sourceId, key.sourceId));
}

async function eligibleAssignees(client: DbLike, businessId: number, identity: ActionIdentity, assigneeId?: number) {
  const permissionKeys = identity.type === "supplier_return" ? ["reports.inventory.view", "purchases.view"] : ["reports.inventory.view"];
  const keys = sql.join(permissionKeys.map((key) => sql`${key}`), sql`, `);
  const result = await client.execute<{ id: number; name: string }>(sql`
    SELECT u.id, u.full_name AS name
    FROM business_memberships m
    JOIN users u ON u.id = m.user_id AND u.is_active
    JOIN roles primary_role ON primary_role.id = m.role_id
    WHERE m.business_id = ${businessId} AND m.status = 'active'
      ${assigneeId === undefined ? sql`` : sql`AND u.id = ${assigneeId}`}
      AND (primary_role.slug = 'owner' OR (
        EXISTS (SELECT 1 FROM user_location_assignments a WHERE a.user_id = u.id
          AND a.business_id = m.business_id AND a.location_id = ${identity.locationId})
        AND (SELECT COUNT(DISTINCT p.key) FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
          WHERE p.key IN (${keys}) AND (rp.role_id = m.role_id OR EXISTS (
            SELECT 1 FROM user_roles ur WHERE ur.business_id = m.business_id AND ur.user_id = u.id AND ur.role_id = rp.role_id
          ))) = ${permissionKeys.length}
      ))
    ORDER BY u.full_name, u.id
  `);
  return result.rows;
}

async function assigneeName(client: DbLike, userId: number | null | undefined) {
  if (userId == null) return null;
  const [user] = await client.select({ name: users.fullName }).from(users).where(eq(users.id, userId));
  return user?.name ?? null;
}

function actionResponse(identity: ActionIdentity, live: ActionCandidate | undefined, saved: StoredAction | undefined, now: Date) {
  const evidence = live?.evidence ?? saved?.evidence;
  if (!evidence) throw new NotFoundError("Recommendation not found.");
  const status = saved ? effectiveActionStatus(saved.status, saved.snoozedUntil, now) : "open";
  return {
    key: actionKey(identity), locationId: identity.locationId, variantId: identity.variantId,
    type: identity.type, evidence, active: Boolean(live), status,
    revision: saved?.revision ?? 0, trackedAt: saved?.createdAt.toISOString() ?? null,
    updatedAt: saved?.updatedAt.toISOString() ?? null, snoozedUntil: status === "snoozed" ? saved?.snoozedUntil?.toISOString() ?? null : null,
    knownExposure: live?.knownExposure ?? null, allowedStatuses: allowedActionStatuses(status, Boolean(live)),
  };
}

export async function listActions(businessId: number, locationIds: number[], filters: ActionQuery, access: Access) {
  const now = new Date();
  const [live, saved] = await Promise.all([
    currentActionCandidates(businessId, locationIds, now, access),
    locationIds.length ? db.select().from(inventoryHealthActions).where(and(
      eq(inventoryHealthActions.businessId, businessId), inArray(inventoryHealthActions.locationId, locationIds),
    )) : [],
  ]);
  const merged = new Map(saved.filter((row) => row.type !== "supplier_return" || access.purchase)
    .map((row) => [actionKey(row), actionResponse(row, undefined, row, now)]));
  const states = new Map(saved.map((row) => [actionKey(row), row]));
  for (const candidate of live.candidates) {
    const key = actionKey(candidate);
    merged.set(key, actionResponse(candidate, candidate, states.get(key), now));
  }
  const matches = Array.from(merged.values()).filter((row) => {
    if (filters.type && filters.type !== row.type) return false;
    if (filters.status === "all") return true;
    if (filters.status === "active") return row.active && ["open", "under_review", "in_progress"].includes(row.status);
    return row.status === filters.status;
  }).sort((a, b) => Number(b.active) - Number(a.active) || Number(b.evidence.priority === "high") - Number(a.evidence.priority === "high") ||
    (b.evidence.daysSinceLastSale ?? 0) - (a.evidence.daysSinceLastSale ?? 0) || a.key.localeCompare(b.key));
  const offset = (filters.page - 1) * filters.limit;
  return {
    ...live.scope, canManage: access.manage, canViewSupplier: access.purchase,
    page: filters.page, limit: filters.limit, total: matches.length, rows: matches.slice(offset, offset + filters.limit),
  };
}

export async function getActionDetail(businessId: number, identity: ActionIdentity, access: Access, before?: number) {
  if (identity.type === "supplier_return" && !access.purchase) throw new NotFoundError("Recommendation not found.");
  const now = new Date();
  const [live, states] = await Promise.all([
    currentActionCandidates(businessId, [identity.locationId], now, access, identity),
    db.select().from(inventoryHealthActions).where(actionWhere(businessId, identity)).limit(1),
  ]);
  const candidate = live.candidates.find((row) => actionKey(row) === actionKey(identity));
  const saved = states[0];
  const action = actionResponse(identity, candidate, saved, now);
  const [events, supplierQuote, options, assignedTo] = await Promise.all([
    saved ? db.select({
      id: inventoryHealthActionEvents.id, fromStatus: inventoryHealthActionEvents.fromStatus,
      toStatus: inventoryHealthActionEvents.toStatus, note: inventoryHealthActionEvents.note,
      fromAssigneeName: inventoryHealthActionEvents.fromAssigneeName, toAssigneeName: inventoryHealthActionEvents.toAssigneeName,
      actorName: users.fullName, snoozedUntil: inventoryHealthActionEvents.snoozedUntil,
      createdAt: inventoryHealthActionEvents.createdAt,
    }).from(inventoryHealthActionEvents)
      .leftJoin(users, eq(users.id, inventoryHealthActionEvents.actorUserId))
      .where(and(eq(inventoryHealthActionEvents.businessId, businessId), eq(inventoryHealthActionEvents.actionId, saved.id),
        before === undefined ? undefined : lt(inventoryHealthActionEvents.id, before)))
      .orderBy(desc(inventoryHealthActionEvents.id)).limit(51) : [],
    !before && access.cost && candidate?.purchaseId ? previewPurchaseReturn(businessId, candidate.purchaseId, {
      changedItems: [{ purchaseItemId: candidate.sourceId, quantity: candidate.evidence.suggestedQuantity }],
    }, identity.locationId) : null,
    !before && access.manage ? eligibleAssignees(db, businessId, identity) : [],
    assigneeName(db, saved?.assigneeUserId),
  ]);
  const history = events.slice(0, 50);
  return {
    ...action, canManage: access.manage, currency: live.scope.currency, timezone: live.scope.timezone,
    assigneeUserId: saved?.assigneeUserId ?? null, assignedTo, assignees: options,
    history, before: events.length > 50 ? history.at(-1)?.id ?? null : null,
    supplierCreditEstimate: supplierQuote?.data.canSubmit ? supplierQuote.data.goodsCredit.total : null,
    returnDraft: access.return && candidate?.purchaseId ? {
      purchaseId: candidate.purchaseId, purchaseItemId: candidate.sourceId, quantity: candidate.evidence.suggestedQuantity,
    } : null,
  };
}

export async function changeAction(businessId: number, actorUserId: number, identity: ActionIdentity, input: ChangeActionInput, access: Access) {
  if (identity.type === "supplier_return" && !access.purchase) throw new NotFoundError("Recommendation not found.");
  const now = new Date();
  const { candidates } = await currentActionCandidates(businessId, [identity.locationId], now, access, identity);
  const candidate = candidates.find((row) => actionKey(row) === actionKey(identity));
  if (input.snoozedUntil && (input.snoozedUntil <= now || input.snoozedUntil.getTime() - now.getTime() > 90 * 86_400_000)) {
    throw new BadRequestError("Choose a snooze end within the next 90 days.");
  }
  return db.transaction(async (tx) => {
    if (candidate && input.revision === 0) {
      await tx.insert(inventoryHealthActions).values({ ...identity, businessId, evidence: candidate.evidence })
        .onConflictDoNothing({
          target: [inventoryHealthActions.businessId, inventoryHealthActions.locationId, inventoryHealthActions.variantId,
            inventoryHealthActions.type, inventoryHealthActions.sourceId],
        });
    }
    const [saved] = await tx.select().from(inventoryHealthActions).where(actionWhere(businessId, identity)).for("update");
    if (!saved) throw new NotFoundError("Recommendation is no longer available.");
    if (saved.revision !== input.revision) throw new ConflictError("This recommendation changed. Refresh and try again.");
    const current = effectiveActionStatus(saved.status, saved.snoozedUntil, now);
    const nextAssignee = input.assigneeUserId === undefined ? saved.assigneeUserId : input.assigneeUserId;
    const reassigned = nextAssignee !== saved.assigneeUserId;
    if (current === input.status && input.status !== "snoozed" && !input.note && !reassigned) {
      throw new BadRequestError("Change the status or assignee, or enter an action note.");
    }
    if ((current !== input.status || current === "snoozed") && !allowedActionStatuses(current, Boolean(candidate)).includes(input.status)) {
      throw new ConflictError("This status change is unavailable for the current recommendation.");
    }
    let toAssigneeName: string | null = null;
    if (reassigned && nextAssignee !== null) {
      const [target] = await eligibleAssignees(tx, businessId, identity, nextAssignee);
      if (!target) throw new BadRequestError("The assignee must have access to this recommendation and its location.");
      toAssigneeName = target.name;
    }
    const [updated] = await tx.update(inventoryHealthActions).set({
      revision: saved.revision + 1, status: input.status, evidence: candidate?.evidence ?? saved.evidence,
      assigneeUserId: nextAssignee,
      snoozedUntil: input.snoozedUntil ?? null, updatedAt: now,
    }).where(eq(inventoryHealthActions.id, saved.id)).returning();
    await tx.insert(inventoryHealthActionEvents).values({
      businessId, actionId: saved.id, actorUserId, fromStatus: saved.status, toStatus: input.status,
      fromAssigneeName: reassigned ? await assigneeName(tx, saved.assigneeUserId) : null, toAssigneeName,
      note: input.note ?? null, snoozedUntil: input.snoozedUntil ?? null, createdAt: now,
    });
    return actionResponse(identity, candidate, updated!, now);
  });
}
