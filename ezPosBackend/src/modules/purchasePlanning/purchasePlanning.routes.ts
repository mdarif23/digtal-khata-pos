import { Router, type Request } from "express";
import { rateLimit } from "express-rate-limit";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { approvalInput, comparisonInput, draftInput } from "./purchasePlanning.schema.js";
import { approvePurchaseDraft, comparePurchaseSuppliers, previewPurchaseDraft } from "./purchasePlanning.service.js";

const router = Router();
const path = "/api/inventory-intelligence/purchase-plans";
const planningLimit = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => String(req.user!.id),
  message: { success: false, message: "Too many purchase planning requests. Try again in a minute." },
});
const read = [
  requireAuth, requireBusinessContext(), requireLocationAccess(),
  requirePermission("reports.inventory.view"), requirePermission("purchases.view"),
] as const;

function scope(req: Request) {
  return { businessId: getBusinessId(req), locationId: getLocationId(req), actorUserId: req.user!.id, canReadDemand: callerHasPermission(req, "demand.view") };
}

router.post(`${path}/compare`, ...read, planningLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const input = comparisonInput.safeParse(req.body);
    if (!input.success) throw new BadRequestError(input.error.issues[0]?.message ?? "Invalid supplier comparison.");
    res.json({ success: true, data: await comparePurchaseSuppliers(scope(req), input.data) });
  } catch (error) {
    sendSafeError(res, error, "Unable to compare purchase suppliers.");
  }
});

router.post(`${path}/preview`, ...read, planningLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const input = draftInput.safeParse(req.body);
    if (!input.success) throw new BadRequestError(input.error.issues[0]?.message ?? "Invalid purchase draft.");
    res.json({ success: true, data: await previewPurchaseDraft(scope(req), input.data) });
  } catch (error) {
    sendSafeError(res, error, "Unable to review the purchase draft.");
  }
});

router.post(`${path}/approve`, ...read, requireFullAccess,
  requirePermission("purchases.create"), requirePermission("purchases.edit"), planningLimit, async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const input = approvalInput.safeParse(req.body);
      if (!input.success) throw new BadRequestError("A reviewed draft and explicit approval are required.");
      const data = await approvePurchaseDraft(scope(req), input.data.draftToken);
      res.status(data.replayed ? 200 : 201).json({ success: true, data });
    } catch (error) {
      sendSafeError(res, error, "Unable to approve the purchase draft.");
    }
  });

export default router;
