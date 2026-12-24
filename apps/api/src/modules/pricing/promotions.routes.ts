import express from "express";
import * as promotionsController from "./promotions.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requirePermission } from "../../middleware/permissions.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { previewPromotionProfitability } from "../sales/salesExchange.controller.js";

const router = express.Router();
const read = [requireAuth, requireBusinessContext()] as const;
const write = [...read, requireFullAccess] as const;

// Auto-applied promotions (Phase 5, approved §14): CRUD reuses the coupons
// permission keys (promotions.view / promotions.manage). The coupon API
// (modules/promotions → /api/coupons) is untouched.
router.get(
  "/api/promotions",
  ...read,
  requirePermission("promotions.view"),
  promotionsController.listPromotions,
);
// POS-facing active bundles (Bundle & Combo Phase 2) — MUST precede
// /api/promotions/:id. Gated pos.view (cashiers never hold promotions.view;
// promotions are store configuration that applies by itself).
router.get(
  "/api/promotions/active-bundles",
  ...read,
  requirePermission("pos.view"),
  promotionsController.listActiveBundlePromotions,
);
router.post(
  "/api/promotions/profitability-preview",
  ...read,
  requireLocationAccess(),
  requirePermission("promotions.view"),
  requirePermission("products.view_cost"),
  previewPromotionProfitability,
);
router.get(
  "/api/promotions/:id",
  ...read,
  requirePermission("promotions.view"),
  promotionsController.getPromotion,
);
router.post(
  "/api/promotions",
  ...write,
  requirePermission("promotions.manage"),
  promotionsController.createPromotion,
);
router.patch(
  "/api/promotions/:id",
  ...write,
  requirePermission("promotions.manage"),
  promotionsController.updatePromotion,
);
router.delete(
  "/api/promotions/:id",
  ...write,
  requirePermission("promotions.manage"),
  promotionsController.deletePromotion,
);

export default router;
