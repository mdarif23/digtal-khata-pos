import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { requireFeature } from "../../middleware/entitlements.js";
import { requireOptionalLocation } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import { listInventoryReconciliation, reconciliationViews } from "./inventoryReconciliation.js";
import { resolveHealthLocations } from "./inventoryHealth.service.js";
import { healthScopeQuery } from "./inventoryHealth.validation.js";
import { checkStockExport, exportStockWorklist, getInsights, getRecommendation, getRecommendations, getSettings, getStockWorklist, getSummary, getVariant,
  getPurchaseWarnings, getStockBalance, priceClearance, updateRecommendation, updateSettings } from "./inventoryHealth.controller.js";

import { getAlertSettings, getInventoryAlerts, getInventoryTrends, updateAlertSettings } from "./inventoryHealth.controller.js";

const router = Router();
const read = [requireAuth, requireBusinessContext(), requirePermission("reports.inventory.view")] as const;
const write = [...read, requirePermission("settings.edit"), requireFullAccess] as const;

router.use("/api/inventory-health", (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

router.get("/api/inventory-health/alerts", ...read, getInventoryAlerts);
router.get("/api/inventory-health/reconciliation", ...read, async (req, res) => {
  const filters = healthScopeQuery.extend({
    view: z.enum(reconciliationViews), page: z.coerce.number().int().min(1).max(10_000).default(1),
    days: z.coerce.number().int().min(1).max(365).default(30),
  }).safeParse(req.query);
  if (!filters.success) return res.status(400).json({ message: "Invalid inventory reconciliation filters." });
  try {
    return res.json(await listInventoryReconciliation(
      getBusinessId(req), await resolveHealthLocations(req, filters.data.locationId), callerHasPermission(req, "products.view_cost"), filters.data,
    ));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load inventory reconciliation.");
  }
});
router.get("/api/inventory-health/trends", ...read, getInventoryTrends);
router.get("/api/inventory-health/alert-settings", ...read, requirePermission("settings.edit"), getAlertSettings);
router.put("/api/inventory-health/alert-settings", ...write, updateAlertSettings);
router.get("/api/inventory-health/summary", ...read, getSummary);
router.get("/api/inventory-health/stock-balancing", ...read, requirePermission("inventory.transfer"), getStockBalance);
router.post("/api/inventory-health/purchase-warnings", requireAuth, requireBusinessContext(),
  requirePermission("purchases.create"), requireOptionalLocation(), getPurchaseWarnings);
router.get("/api/inventory-health/insights", ...read, getInsights);
router.get("/api/inventory-health/recommendations", ...read, getRecommendations);
router.get("/api/inventory-health/recommendations/:key", ...read, getRecommendation);
router.patch("/api/inventory-health/recommendations/:key", ...read,
  requirePermission("inventory.health.recommendations.manage"), requireFullAccess, updateRecommendation);
router.post("/api/inventory-health/pricing-simulation", ...read, requirePermission("products.view_cost"), priceClearance);
router.get("/api/inventory-health/products", ...read, getStockWorklist);
router.get("/api/inventory-health/products/:variantId", ...read, getVariant);
router.head("/api/inventory-health/export", ...read, requireFeature("exports"), checkStockExport);
router.get("/api/inventory-health/export", ...read, requireFeature("exports"), exportStockWorklist);
router.get("/api/inventory-health/settings", ...read, getSettings);
router.patch("/api/inventory-health/settings", ...write, updateSettings);
router.patch("/api/inventory-health/settings/categories/:categoryId", ...write, updateSettings);
router.delete("/api/inventory-health/settings/categories/:categoryId", ...write, updateSettings);

export default router;
