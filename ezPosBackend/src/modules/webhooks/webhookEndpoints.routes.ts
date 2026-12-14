import express from "express";
import * as webhooksController from "./webhookEndpoints.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessAccess, requireFullAccess } from "../../middleware/business.js";
import { webhookAccess } from "./webhookAccess.js";

import { trackChannelWrite } from "../../middleware/channelReceipt.js";
const router = express.Router();

// Enforce the same store boundary on every action.
const portal = [requireAuth, requireBusinessAccess(), requireFullAccess] as const;

router.post(
  "/api/businesses/:businessId/webhooks",
  ...portal,
  webhookAccess("create"),
  trackChannelWrite("createWebhookEndpoint"),
  webhooksController.createWebhookEndpoint,
);
router.get(
  "/api/businesses/:businessId/webhooks",
  requireAuth,
  requireBusinessAccess(),
  webhookAccess("view"),
  webhooksController.getWebhookEndpoints,
);
router.delete(
  "/api/businesses/:businessId/webhooks/:endpointId",
  requireAuth,
  requireBusinessAccess(),
  webhookAccess("archive"),
  trackChannelWrite("removeWebhookEndpoint"),
  webhooksController.removeWebhookEndpoint,
);
router.get(
  "/api/businesses/:businessId/webhooks/:endpointId/deliveries",
  // L3-002: the deliveries (order-event payloads) were readable even in
  // read-only mode — full portal access required like every sibling.
  requireAuth,
  requireBusinessAccess(),
  requireFullAccess,
  webhookAccess("history"),
  webhooksController.getWebhookDeliveries,
);
router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/test",
  ...portal,
  webhookAccess("test"),
  trackChannelWrite("testWebhookEndpoint"),
  webhooksController.testWebhookEndpoint,
);

router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/resume",
  ...portal,
  webhookAccess("edit"),
  trackChannelWrite("resumeEndpoint"),
  webhooksController.resumeEndpoint,
);
router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/deliveries/:deliveryId/replay",
  ...portal,
  webhookAccess("replay"),
  trackChannelWrite("replayDelivery"),
  webhooksController.replayDelivery,
);
router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/settings",
  ...portal,
  webhookAccess("edit"),
  trackChannelWrite("manageEndpoint"),
  webhooksController.manageEndpoint,
);
router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/recover",
  ...portal,
  webhookAccess("replay"),
  trackChannelWrite("recoverDeliveries"),
  webhooksController.recoverDeliveries,
);
router.get(
  "/api/businesses/:businessId/webhooks/:endpointId/deliveries/:deliveryId",
  ...portal,
  webhookAccess("history"),
  webhooksController.deliveryDetail,
);
router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/keys",
  ...portal,
  webhookAccess("rotate"),
  trackChannelWrite("rotateKey"),
  webhooksController.rotateKey,
);
router.get(
  "/api/businesses/:businessId/webhooks/:endpointId/performance",
  ...portal,
  webhookAccess("history"),
  webhooksController.getPerformance,
);
router.post(
  "/api/businesses/:businessId/webhooks/:endpointId/monitor",
  ...portal,
  webhookAccess("edit"),
  trackChannelWrite("saveMonitor"),
  webhooksController.saveMonitor,
);
router.get(
  "/api/businesses/:businessId/webhooks/:endpointId/activity",
  ...portal,
  webhookAccess("audit"),
  webhooksController.getActivity,
);
export default router;
