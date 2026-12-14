import type { Request } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope, resolveRequestLocation } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { getEntitlements, planHasFeature, type PlanFeatureKey } from "../../services/entitlements.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";

export const assistantScopeSchema = z.union([
  z.strictObject({ kind: z.literal("current") }),
  z.strictObject({ kind: z.literal("assigned") }),
  z.strictObject({ kind: z.literal("locations"), ids: z.array(z.int().positive()).min(1).max(50) }),
  z.strictObject({ kind: z.literal("business") }),
]);

export type AssistantScopeSelection = z.infer<typeof assistantScopeSchema>;
export const resolvedAssistantScopeSchema = z.union([
  z.strictObject({ kind: z.literal("business") }),
  z.strictObject({ kind: z.literal("locations"), ids: z.array(z.int().positive()).min(1).max(50).readonly() }),
]);
export type AssistantScope = z.infer<typeof resolvedAssistantScopeSchema>;

export interface AssistantContext {
  businessId: number;
  actorUserId: number;
  scope: AssistantScope;
  permissions: string[];
  features: ReadonlySet<PlanFeatureKey>;
}

export type AssistantAccess = Omit<AssistantContext, "scope"> & {
  businessWide: boolean;
  locationIds: number[];
};

export function selectAssistantScope(selection: AssistantScopeSelection | AssistantScope, allowed: readonly number[],
  businessWide: boolean, current?: number): AssistantScope {
  if (selection.kind === "business") {
    if (!businessWide) throw new ForbiddenError("Business-wide assistant access is required.");
    return { kind: "business" };
  }
  const ids = selection.kind === "assigned" ? allowed : selection.kind === "locations" ? selection.ids :
    current === undefined ? [] : [current];
  if (!ids.length || ids.some((id) => !allowed.includes(id))) {
    throw new ForbiddenError("Assistant location is outside your authorized scope.");
  }
  const selected = [...new Set(ids)].sort((a, b) => a - b);
  if (selected.length > 50) throw new BadRequestError("Select up to 50 assistant locations.");
  return { kind: "locations", ids: selected };
}

export async function loadAssistantAccess(req: Request): Promise<AssistantAccess> {
  const businessId = getBusinessId(req);
  const entitlement = await getEntitlements(businessId);
  if (!callerHasPermission(req, "ai.assistant.use") || req.subscriptionAccess?.accessMode !== "full" ||
      !planHasFeature(entitlement, "aiAssistant")) {
    throw new ForbiddenError("Assistant access is unavailable.", "AI_ACCESS_DENIED");
  }
  const assigned = await getAssignedLocationScope(req);
  const actorUserId = req.user!.id;
  const features = new Set((Object.keys(entitlement.plan?.features ?? {}) as PlanFeatureKey[])
    .filter((feature) => planHasFeature(entitlement, feature)));
  return { businessId, actorUserId, businessWide: assigned === null,
    locationIds: assigned ?? await listAccessibleLocationIds(businessId, actorUserId, true), permissions: req.membership!.permissions, features };
}

export async function loadAssistantContext(req: Request, selection: AssistantScopeSelection): Promise<AssistantContext> {
  const access = await loadAssistantAccess(req);
  const current = selection.kind === "current" ? (await resolveRequestLocation(req)).locationId : undefined;
  return { ...access, scope: selectAssistantScope(selection, access.locationIds, access.businessWide, current) };
}
