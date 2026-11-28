import express from "express";
import * as demandController from "./demand.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";

const router = express.Router();

// Business context from the X-Business-Id header. Demands aggregate
// business-wide, so list/suggest do NOT pin a location; recording a
// request does (X-Location-Id, or the business default) because the
// availability classification is per-location.
const read = [requireAuth, requireBusinessContext()] as const;
const write = [...read, requireFullAccess] as const;

// ---------------------------------------------------------------------------
// Record a customer request (POS quick request + dashboard) — static
// segments must register before any future /:id route.
// ---------------------------------------------------------------------------
router.post(
  "/api/product-demands/requests",
  ...read,
  requireLocationAccess(),
  requireFullAccess,
  requirePermission("demand.request.create"),
  demandController.createDemandRequest,
);

// ---------------------------------------------------------------------------
// Tracker list + autocomplete
// ---------------------------------------------------------------------------
router.get(
  "/api/product-demands",
  ...read,
  requirePermission("demand.view"),
  demandController.listDemands,
);

router.get(
  "/api/product-demands/suggest",
  ...read,
  requirePermission("demand.request.create"),
  demandController.suggestDemandNames,
);

// Analytics (static segment — before /:id). Exposes cost/profit data,
// so it follows the financial-report audience.
router.get(
  "/api/product-demands/analytics",
  ...read,
  requirePermission("demand.analytics.view"),
  demandController.getDemandAnalytics,
);

// Dashboard stats (static segment — before /:id).
router.get(
  "/api/product-demands/dashboard",
  ...read,
  requirePermission("demand.view"),
  demandController.getDemandDashboard,
);

// Per-business thresholds & notification prefs (static segment — /:id).
router.get(
  "/api/product-demands/settings",
  ...read,
  requirePermission("demand.view"),
  demandController.getDemandSettings,
);

router.patch(
  "/api/product-demands/settings",
  ...write,
  requirePermission("demand.settings.manage"),
  demandController.patchDemandSettings,
);

// ---------------------------------------------------------------------------
// Workflow: transitions + duplicate merge. Later phases add /link-product,
// /create-product, /create-purchase-order with their own permission keys.
// ---------------------------------------------------------------------------
router.patch(
  "/api/product-demands/:id/status",
  ...write,
  requirePermission("demand.manage"),
  demandController.patchDemandStatus,
);

router.get(
  "/api/product-demands/:id",
  ...read,
  requirePermission("demand.view"),
  demandController.getDemandDetail,
);

router.post(
  "/api/product-demands/:id/merge",
  ...write,
  requirePermission("demand.manage"),
  demandController.mergeDemand,
);

// ---------------------------------------------------------------------------
// Phase 3 — catalog + purchase bridge. create-product also needs the
// products.create permission (it calls the real creation service).
// ---------------------------------------------------------------------------
router.post(
  "/api/product-demands/:id/link-product",
  ...write,
  requirePermission("demand.manage"),
  demandController.linkDemandProduct,
);

router.post(
  "/api/product-demands/:id/create-product",
  ...write,
  // Product creation inserts opening stock rows keyed by location — the
  // same requirement as POST /api/product.
  requireLocationAccess(),
  requirePermission("demand.manage"),
  requirePermission("products.create"),
  demandController.createDemandProduct,
);

router.post(
  "/api/product-demands/:id/create-purchase-order",
  ...write,
  requirePermission("demand.purchase.manage"),
  demandController.createDemandPurchaseOrder,
);

// ---------------------------------------------------------------------------
// Phase 4 — customer interest + "product arrived" notifications.
// ---------------------------------------------------------------------------
router.patch(
  "/api/product-demands/:id/requests/:requestId",
  ...write,
  requirePermission("demand.manage"),
  demandController.patchDemandRequest,
);

router.post(
  "/api/product-demands/:id/notify-customers",
  ...write,
  requirePermission("demand.notify.manage"),
  demandController.notifyDemandCustomers,
);

export default router;
