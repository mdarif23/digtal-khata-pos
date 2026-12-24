import type { Request, Response } from "express";
import { callerHasPermission } from "../../middleware/permissions.js";
import { listRuleDefinitions } from "../lossPrevention/rules.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { z } from "zod";
import * as notificationsService from "../../services/notifications.js";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import { env } from "../../config/env.js";
import { getEntitlements, planHasFeature } from "../../services/entitlements.js";

const readSchema = z.object({ ids: z.array(z.number().int().positive()).min(1).max(200) });
const prefSchema = z.object({
  kind: z.string().trim().min(1).max(40),
  muted: z.boolean(),
});

async function inventoryAccess(req: Request): Promise<notificationsService.InventoryNotificationAccess | undefined> {
  const reports = callerHasPermission(req, "reports.inventory.view");
  const cost = callerHasPermission(req, "products.view_cost");
  const purchase = callerHasPermission(req, "purchases.view");
  const pricing = callerHasPermission(req, "pricing.history.view") || callerHasPermission(req, "pricing.product.manage");
  const supplierRisk = {
    procurement: purchase,
    issues: purchase && callerHasPermission(req, "suppliers.view_issues"),
    payments: purchase && callerHasPermission(req, "suppliers.view_ledger"),
    credit: purchase && callerHasPermission(req, "suppliers.view_ledger") && callerHasPermission(req, "suppliers.manage_credit"),
  };
  const ruleKeys = callerHasPermission(req, "audit.view") ? listRuleDefinitions((permission) => callerHasPermission(req, permission)).map(({ id }) => id) : [];
  const isOwner = callerHasPermission(req, "*");
  const businessId = getBusinessId(req);
  const reviewAccess = env.aiAssistantMockEnabled && req.subscriptionAccess?.accessMode === "full" &&
    callerHasPermission(req, "ai.assistant.use") && callerHasPermission(req, "reports.sales.view") &&
    planHasFeature(await getEntitlements(businessId), "aiAssistant");
  if (!isOwner && !reports && !purchase && !pricing && !reviewAccess && ruleKeys.length === 0) return undefined;
  const locations = await listAccessibleLocationIds(businessId, req.user!.id, isOwner);
  return {
    locations,
    cost, purchase, reports, pricing, supplierRisk, cashRisk: isOwner, transfer: callerHasPermission(req, "inventory.transfer"),
    ...(ruleKeys.length && { lossPrevention: { ruleKeys, locations: isOwner ? null : locations } }),
    ...(reviewAccess && { assistantReviews: { businessWide: isOwner } }),
  };
}

export async function list(req: Request, res: Response) {
  try {
    const rows = await notificationsService.listNotifications(
      getBusinessId(req),
      req.user!.id, 50, await inventoryAccess(req),
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return sendSafeError(res, err, "Unable to list notifications.");
  }
}

export async function unread(req: Request, res: Response) {
  try {
    const count = await notificationsService.unreadCount(
      getBusinessId(req),
      req.user!.id, await inventoryAccess(req),
    );
    return res.status(200).json({ success: true, data: { count } });
  } catch (err) {
    return sendSafeError(res, err, "Unable to count notifications.");
  }
}

export async function markRead(req: Request, res: Response) {
  try {
    const parsed = readSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ success: false, message: "Provide notification ids." });
    }
    await notificationsService.assertNotificationsVisible(
      getBusinessId(req),
      req.user!.id,
      parsed.data.ids, await inventoryAccess(req),
    );
    await notificationsService.markRead(
      getBusinessId(req),
      req.user!.id,
      parsed.data.ids,
    );
    return res.status(200).json({ success: true });
  } catch (err) {
    return sendSafeError(res, err, "Unable to mark notifications read.");
  }
}

export async function markAllRead(req: Request, res: Response) {
  try {
    await notificationsService.markAllRead(getBusinessId(req), req.user!.id, await inventoryAccess(req));
    return res.status(200).json({ success: true });
  } catch (err) {
    return sendSafeError(res, err, "Unable to mark notifications read.");
  }
}

export async function getPrefs(req: Request, res: Response) {
  try {
    const prefs = await notificationsService.getPrefs(
      getBusinessId(req),
      req.user!.id,
    );
    return res.status(200).json({ success: true, data: prefs });
  } catch (err) {
    return sendSafeError(res, err, "Unable to read preferences.");
  }
}

export async function setPref(req: Request, res: Response) {
  try {
    const parsed = prefSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid preference." });
    }
    await notificationsService.setPref(
      req.user!.id,
      parsed.data.kind,
      parsed.data.muted,
    );
    return res.status(200).json({ success: true });
  } catch (err) {
    return sendSafeError(res, err, "Unable to save the preference.");
  }
}
