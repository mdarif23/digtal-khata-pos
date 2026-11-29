import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { purchasePdfRateLimit } from "../../middleware/rateLimit.js";
import * as purchaseCommsController from "./purchaseComms.controller.js";

const router = express.Router();
// Location-aware: the X-Location-Id header (or the business default) is
// validated against membership + assignment before any handler runs. Same
// `read` composition as the purchases router.
const read = [
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
] as const;

// NOTE: the numeric guard falls through with next("route") so literal
// sibling segments mounted by other routers still match — Express 5
// path-to-regexp does not support `:id(\\d+)` (purchases.routes.ts
// precedent).

// Purchase order document — HTML for the preview/iframe-print flow.
router.get(
  "/api/purchases/:id/document",
  ...read,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.getPurchaseDocument(req, res);
  },
);

// Purchase order document — server-side PDF (headless Chromium). Rate
// limited per USER: each render is a full browser page print, so a noisy
// client can never hammer the API with them.
router.get(
  "/api/purchases/:id/document.pdf",
  ...read,
  purchasePdfRateLimit,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.getPurchaseDocumentPdf(req, res);
  },
);

export default router;
