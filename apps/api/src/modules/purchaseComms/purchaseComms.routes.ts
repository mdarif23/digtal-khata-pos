import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { commsSendRateLimit, purchaseEmailRateLimit, purchasePdfRateLimit } from "../../middleware/rateLimit.js";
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

// ---- Phase P3: email with PDF attachment -----------------------------------
// Sender resolution: the business's comms `resend` provider row (its own
// verified domain) → platform EMAIL_PROVIDER fallback (console = loud dry
// run in dev). The PDF attached is the SAME document preview/print serve.

// Draft: subject/message template + supplier email + guards.
router.get(
  "/api/purchases/:id/communications/email-draft",
  ...read,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.getEmailDraft(req, res);
  },
);

// Send + record the provider's actual result (sent|failed, never "delivered").
router.post(
  "/api/purchases/:id/communications/email",
  ...write,
  purchaseEmailRateLimit,
  requirePermission("purchases.communicate"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.sendPurchaseEmail(req, res);
  },
);

// Retry a FAILED email as a NEW record (each attempt is separate history).
router.post(
  "/api/purchases/:id/communications/:commId/retry",
  ...write,
  purchaseEmailRateLimit,
  requirePermission("purchases.communicate"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id)) || !/^\d+$/.test(String(req.params.commId))) {
      return next("route");
    }
    return purchaseCommsController.retryPurchaseEmail(req, res);
  },
);

// ---- Phase P5: manual supplier response ------------------------------------
// Response updates reuse purchases.edit (same gravity as the
// outstanding-resolution decisions); the history is readable with
// purchases.view. The lifecycle status of the purchase is NEVER touched.

router.post(
  "/api/purchases/:id/supplier-response",
  ...write,
  requirePermission("purchases.edit"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.recordSupplierResponse(req, res);
  },
);

router.get(
  "/api/purchases/:id/supplier-responses",
  ...read,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchaseCommsController.listSupplierResponses(req, res);
  },
);

// ---- Phase P5 follow-up: the business's default PO message ------------------
// Business-level (not purchase-scoped): one template per channel, stored in
// comm_templates under the `purchase_order` key. Same gate as the send
// actions so the people who send POs can maintain their own default.

router.put(
  "/api/purchases/communication-templates",
  ...write,
  requirePermission("purchases.communicate"),
  purchaseCommsController.savePurchaseMessageTemplate,
);

router.delete(
  "/api/purchases/communication-templates/:channel",
  ...write,
  requirePermission("purchases.communicate"),
  (req, res, next) => {
    if (!/^(whatsapp|email)$/.test(String(req.params.channel))) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid channel." });
    }
    return purchaseCommsController.resetPurchaseMessageTemplate(req, res);
  },
);
export default router;
