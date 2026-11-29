import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { commsSendRateLimit, purchasePdfRateLimit } from "../../middleware/rateLimit.js";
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
// Communication evidence rows are writes — gated like other purchase
// mutations (subscription full access) on top of the permission check.
const write = [...read, requireFullAccess] as const;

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

// ---- Phase P2: WhatsApp Click-to-Chat -------------------------------------
// The recipient is resolved SERVER-SIDE from the supplier's stored numbers;
// only the reviewed message text travels from the client. States are
// evidence-based: prepared → opened → confirmed. Never "delivered"/"read".

// Draft: template message + recipient the send flow starts from.
router.get(
  "/api/purchases/:id/communications/whatsapp-draft",
  ...read,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.getWhatsAppDraft(req, res);
  },
);

// Record the message the user is about to send + return the wa.me link.
router.post(
  "/api/purchases/:id/communications/whatsapp-prepared",
  ...write,
  commsSendRateLimit,
  requirePermission("purchases.communicate"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.prepareWhatsApp(req, res);
  },
);

// prepared → opened (the wa.me window opened on the device).
router.patch(
  "/api/purchases/:id/communications/:commId/status",
  ...write,
  requirePermission("purchases.communicate"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id)) || !/^\d+$/.test(String(req.params.commId))) {
      return next("route");
    }
    return purchaseCommsController.markCommunicationOpened(req, res);
  },
);

// prepared/opened → confirmed (the user attests the message left the
// device — still not a delivery claim).
router.post(
  "/api/purchases/:id/communications/:commId/confirm-sent",
  ...write,
  requirePermission("purchases.communicate"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id)) || !/^\d+$/.test(String(req.params.commId))) {
      return next("route");
    }
    return purchaseCommsController.confirmCommunicationSent(req, res);
  },
);

// Bounded history (latest first) for the drawer timeline.
router.get(
  "/api/purchases/:id/communications",
  ...read,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.listPurchaseCommunications(req, res);
  },
);

export default router;
