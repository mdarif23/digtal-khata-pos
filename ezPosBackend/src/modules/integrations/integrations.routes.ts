import { createMerchantAccount, recoverPayment } from "./merchantAccount.js";
import { channelPolicy } from "./channelPolicy.js";
import express from "express";
import * as integrationsController from "./integrations.controller.js";
import { requirePermission } from "../../middleware/permissions.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessAccess, requireFullAccess } from "../../middleware/business.js";
import { requireBusinessModePortal } from "../../middleware/storefront.js";

import { trackChannelWrite } from "../../middleware/channelReceipt.js";
const router = express.Router();

// Portal integration management — owner workflows on an online-capable
// business, full access required.
const portal = [
  requireAuth,
  requireBusinessAccess(),
  requireFullAccess,
  requirePermission("integrations.manage"),
  requireBusinessModePortal("online_only", "omnichannel"),
] as const;

router.post(
  "/api/businesses/:businessId/integrations/woocommerce/connect",
  ...portal,
  trackChannelWrite("connectStore"),
  integrationsController.connectStore,
);
router.get(
  "/api/businesses/:businessId/integrations",
  requireAuth,
  requireBusinessAccess(),
  requirePermission("integrations.manage"),
  integrationsController.listIntegrations,
);
router.post(
  "/api/businesses/:businessId/integrations/:integrationId/disconnect",
  requireAuth,
  requireBusinessAccess(),
  requirePermission("integrations.manage"),
  integrationsController.requireStoreAccess,
  trackChannelWrite("disconnectStore"),
  integrationsController.disconnectStore,
);
router.post(
  "/api/businesses/:businessId/integrations/:integrationId/sync-products",
  ...portal,
  integrationsController.requireStoreAccess,
  trackChannelWrite("syncProducts"),
  integrationsController.syncProducts,
);
router.post(
  "/api/businesses/:businessId/integrations/:integrationId/sync-stock",
  ...portal,
  integrationsController.requireStoreAccess,
  trackChannelWrite("syncStock"),
  integrationsController.syncStock,
);
router.get(
  "/api/businesses/:businessId/integrations/:integrationId/logs",
  requireAuth,
  requireBusinessAccess(),
  requirePermission("integrations.manage"),
  integrationsController.requireStoreAccess,
  integrationsController.getSyncLogs,
);

/**
 * WooCommerce webhook delivery. Public by design — authenticity comes from
 * the HMAC signature over the raw body; the URL token merely routes to the
 * integration. Raw body must be captured exactly as sent.
 */
router.post(
  "/api/integrations/woocommerce/webhook/:token",
  // Raw body is captured by the app-level json parser (verify callback).
  integrationsController.woocommerceWebhook,
);

import { syncQueue } from "./syncQueue.js";
router.get(
  "/api/businesses/:businessId/integrations/:integrationId/queue",
  ...portal,
  integrationsController.requireStoreAccess,
  syncQueue,
);
router.post(
  "/api/businesses/:businessId/integrations/:integrationId/queue/:jobId/retry",
  ...portal,
  integrationsController.requireStoreAccess,
  trackChannelWrite("retryJob"),
  syncQueue,
);
router.get(
  "/api/businesses/:businessId/integrations/:integrationId/health",
  ...portal,
  integrationsController.requireStoreAccess,
  integrationsController.checkStore,
);
router.post(
  "/api/businesses/:businessId/integrations/:integrationId/recover-payment",
  ...portal,
  requirePermission("*"),
  trackChannelWrite("recoverPayment"),
  recoverPayment,
);
router.post(
  "/api/businesses/:businessId/integrations/:integrationId/merchant-account",
  ...portal,
  requirePermission("*"),
  trackChannelWrite("merchantAccount"),
  createMerchantAccount,
);
const settings = "/api/businesses/:businessId/integrations/:integrationId/policy";
router.get(settings, ...portal, integrationsController.requireStoreAccess, channelPolicy);
router.put(
  settings,
  ...portal,
  integrationsController.requireStoreAccess,
  trackChannelWrite("policy"),
  channelPolicy,
);
export default router;
