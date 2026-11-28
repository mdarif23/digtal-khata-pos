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

export default router;
