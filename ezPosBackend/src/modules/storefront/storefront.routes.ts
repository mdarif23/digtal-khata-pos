import { resetSandbox } from "./sandbox.js";
import express from "express";
import * as v1c from "./storefront.v1.controller.js";
import * as keysC from "./storefront.keys.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessAccess, requireFullAccess } from "../../middleware/business.js";
import { requirePermission } from "../../middleware/permissions.js";
import {
  authenticateStorefrontKey,
  requireBusinessMode,
  requireBusinessModePortal,
  requireStorefrontScope,
} from "../../middleware/storefront.js";

/**
 * Storefront surfaces (Phase 9.2).
 *
 * /api/v1/storefront/* — public API for customer storefronts, authenticated
 * by API keys (not user sessions). All routes require an online-capable
 * business mode; catalog reads need the publishable or secret key, order
 * submission requires the secret key with the orders:write scope.
 *
 * /api/businesses/:businessId/storefront/keys — portal management of keys
 * (business-member authenticated, full access required).
 */
import { trackChannelWrite } from "../../middleware/channelReceipt.js";
const router = express.Router();

const keyAuth = [authenticateStorefrontKey] as const;

router.get(
  ["/api/v1/storefront/products", "/api/v2/storefront/products"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("products:read"),
  v1c.getProducts,
);
router.get(
  ["/api/v1/storefront/products/:productId", "/api/v2/storefront/products/:productId"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("products:read"),
  v1c.getProductDetail,
);
router.get(
  ["/api/v1/storefront/categories", "/api/v2/storefront/categories"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("products:read"),
  v1c.getCategories,
);
router.get(
  ["/api/v1/storefront/brands", "/api/v2/storefront/brands"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("products:read"),
  v1c.getBrands,
);
router.get(
  ["/api/v1/storefront/inventory", "/api/v2/storefront/inventory"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("inventory:read"),
  v1c.getAvailability,
);
router.post(
  ["/api/v1/storefront/orders", "/api/v2/storefront/orders"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:write"),
  v1c.createOrder,
);
router.get(
  ["/api/v1/storefront/orders/:orderId", "/api/v2/storefront/orders/:orderId"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:read"),
  v1c.getOrderStatus,
);

router.get(
  "/api/v2/storefront/shipping-options",
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:write"),
  v1c.shippingOptions,
);
router.post(
  "/api/v2/storefront/quote",
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:write"),
  v1c.createOrder,
);
router.post(
  ["/api/v2/storefront/orders/:orderId/cancel", "/api/v2/storefront/orders/:orderId/returns"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:manage"),
  v1c.manageOrder,
);
import { splitCheckout } from "./splitCheckout.js";
router.post(
  ["/api/v2/storefront/split/quote", "/api/v2/storefront/split/orders"],
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:write"),
  splitCheckout,
);
router.get(
  "/api/v2/storefront/split/orders/:checkoutId",
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:read"),
  splitCheckout,
);
import { requestExchange } from "./websiteExchanges.js";
router.post(
  "/api/v2/storefront/orders/:orderId/exchanges",
  ...keyAuth,
  requireBusinessMode("online_only", "omnichannel"),
  requireStorefrontScope("orders:manage"),
  requestExchange,
);
// Portal key management.
// K3-002: minting `ezpos_sk_` secret keys (one-time secret, orders:write)
// was reachable by ANY active member — storefront.manage is the authority
// (catalog keys exist for it).
const portal = [requireAuth, requireBusinessAccess(), requirePermission("storefront.manage")] as const;
router.post(
  "/api/businesses/:businessId/storefront/keys",
  ...portal,
  requireFullAccess,
  requireBusinessModePortal("online_only", "omnichannel"),
  trackChannelWrite("createKey"),
  keysC.createKey,
);
router.get("/api/businesses/:businessId/storefront/keys", ...portal, keysC.listKeys);
router.post(
  "/api/businesses/:businessId/storefront/keys/:keyId/revoke",
  ...portal,
  trackChannelWrite("revokeKey"),
  keysC.revokeKey,
);

router.post(
  "/api/businesses/:businessId/storefront/keys/:keyId/resume",
  ...portal,
  requireFullAccess,
  requireBusinessModePortal("online_only", "omnichannel"),
  trackChannelWrite("resumeKey"),
  keysC.resumeKey,
);

router.post(
  "/api/businesses/:businessId/storefront/keys/:keyId/reset",
  ...portal,
  requireFullAccess,
  trackChannelWrite("sandbox.reset"),
  resetSandbox,
);
export default router;
