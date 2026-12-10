import express from "express";
import * as pricingController from "./pricing.controller.js";
import * as priceListsController from "./priceLists.controller.js";
import * as intelligence from "./pricing.intelligence.controller.js";
import * as schedules from "./pricing.schedules.controller.js";
import { requireFeature } from "../../middleware/entitlements.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";

const router = express.Router();
// Read chain: authenticated + verified owner membership + tenant context.
// Location-aware: the X-Location-Id header scopes per-location cost reads.
const read = [
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
] as const;
// State-changing chain additionally requires full subscription access.
const write = [...read, requireFullAccess] as const;
const costRead = [...read, requirePermission("pricing.view"), requirePermission("products.view_cost")] as const;

router.get("/api/pricing/intelligence/profitability", ...costRead, requirePermission("reports.financial.view"),
  requireFeature("advancedReports"), intelligence.getProfitability);
router.get("/api/pricing/intelligence/recommendations", ...costRead, intelligence.getRecommendations);
router.post("/api/pricing/intelligence/simulate", ...read, requirePermission("pricing.view"), intelligence.postSimulation);
router.get("/api/pricing/schedules", ...read, requirePermission("pricing.history.view"), schedules.list);
router.post("/api/pricing/schedules", ...write, requirePermission("pricing.manage"), schedules.create);
router.post("/api/pricing/schedules/:id/:action", ...write, requirePermission("pricing.product.manage"), schedules.decide);

router.get("/api/pricing/price-lists", ...read, requirePermission("pricing.view"), priceListsController.getPriceLists);
router.get("/api/pricing/price-lists/options", ...read, requirePermission("pricing.manage"), priceListsController.getPriceListOptions);
router.post("/api/pricing/price-lists", ...write, requirePermission("pricing.manage"), priceListsController.putPriceList);
router.put("/api/pricing/price-lists/:id", ...write, requirePermission("pricing.manage"), priceListsController.putPriceList);

router.get(
  "/api/pricing/settings",
  ...read,
  requirePermission("pricing.view"),
  pricingController.getPricingSettings,
);
router.put(
  "/api/pricing/settings",
  ...write,
  requirePermission("pricing.manage"),
  pricingController.putPricingSettings,
);
// Price preview: read-only computation, never persists (report §0/§14).
router.post(
  "/api/pricing/preview",
  ...read,
  requirePermission("pricing.view"),
  pricingController.postPreview,
);

// --- Rules (Phase 2) --------------------------------------------------------
router.get(
  "/api/pricing/rules",
  ...read,
  requirePermission("pricing.view"),
  pricingController.listRules,
);
router.post(
  "/api/pricing/rules",
  ...write,
  requirePermission("pricing.manage"),
  pricingController.createRule,
);
router.patch(
  "/api/pricing/rules/:id",
  ...write,
  requirePermission("pricing.manage"),
  pricingController.patchRule,
);
router.delete(
  "/api/pricing/rules/:id",
  ...write,
  requirePermission("pricing.manage"),
  pricingController.deleteRule,
);

// --- Effective pricing + materialization (Phase 2) --------------------------
router.get(
  "/api/pricing/products/:variantId/price",
  ...read,
  requirePermission("pricing.view"),
  pricingController.getVariantPricing,
);
// THE pricing-module write path for the effective selling price (rule_apply
// + history + audit). Manual price edits stay on the product module.
router.put(
  "/api/pricing/products/:variantId/price",
  ...write,
  requirePermission("pricing.product.manage"),
  pricingController.applyVariantPrice,
);

// --- Price history (Phase 2) -------------------------------------------------
router.get(
  "/api/pricing/history",
  ...read,
  requirePermission("pricing.history.view"),
  pricingController.listPriceHistory,
);
router.post("/api/pricing/history/:id/restore", ...write, requirePermission("pricing.product.manage"),
  pricingController.postRestorePrice);

// --- Bulk update (Phase 8) ----------------------------------------------------
router.post(
  "/api/pricing/bulk",
  ...write,
  requirePermission("pricing.bulk_update"),
  pricingController.postBulkUpdate,
);

// --- Mode A proposals (Phase 8) ------------------------------------------------
router.get(
  "/api/pricing/proposals",
  ...read,
  requirePermission("pricing.history.view"),
  pricingController.listProposalsHandler,
);
// Generation is a configuration read/write sweep; decisions materialize
// prices, so they require the product-pricing permission.
router.post(
  "/api/pricing/proposals/generate",
  ...write,
  requirePermission("pricing.manage"),
  pricingController.postGenerateProposals,
);
router.post(
  "/api/pricing/proposals/bulk-approve",
  ...write,
  requirePermission("pricing.product.manage"),
  pricingController.postBulkApproveProposals,
);
router.post(
  "/api/pricing/proposals/:id/:decision",
  ...write,
  requirePermission("pricing.product.manage"),
  pricingController.postProposalDecision,
);

// --- Mode B auto-update sweep (Phase 8) ----------------------------------------
router.post(
  "/api/pricing/auto-update/run",
  ...write,
  requirePermission("pricing.manage"),
  pricingController.postAutoUpdateRun,
);

export default router;
