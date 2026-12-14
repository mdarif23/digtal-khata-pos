import {parcelAction,statementReview,serviceHistory} from "./parcelReview.js";
import {exceptions,handleException,stockByBranch} from "./storefrontOperations.js";
import express from "express";
import * as ordersAdminController from "./ordersAdmin.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessAccess,
  requireFullAccess,
} from "../../middleware/business.js";
import { requirePermission } from "../../middleware/permissions.js";
import { steadfastWebhookRoute } from "./steadfast.service.js";

import {reviewExchanges} from "../storefront/websiteExchanges.js";
const router = express.Router();


// Unified order management — reads stay available in read-only mode;
// fulfillment and payment actions mutate. Every route is permission-gated
// (module two §11); the frontend nav is cosmetic only.
const read = [requireAuth, requireBusinessAccess()] as const;
const write = [...read, requireFullAccess] as const;
const orderId = "/api/businesses/:businessId/orders/:orderId";

router.get(orderId+"/exchanges",...read,requirePermission("orders.view"),requirePermission("sales.return"),reviewExchanges);
router.post(orderId+"/exchanges/:requestId/decline",...write,requirePermission("orders.view"),requirePermission("sales.return"),reviewExchanges);
router.get("/api/businesses/:businessId/orders/statement-review",...read,requirePermission("*"),statementReview);
router.post("/api/businesses/:businessId/orders/statement-review",...write,requirePermission("*"),statementReview);
router.get(`${orderId}/service-updates`,...read,requirePermission("orders.view"),serviceHistory);
router.post(`${orderId}/parcel`,...write,requirePermission("orders.view"),requirePermission("orders.manage_shipping"),parcelAction);
router.get(`${orderId}/fulfillment-location`, ...read, requirePermission("orders.process"), ordersAdminController.getOrderFulfillmentLocations);
router.patch(`${orderId}/fulfillment-location`, ...write, requirePermission("orders.process"), ordersAdminController.updateOrderFulfillmentLocation);

router.put("/api/businesses/:businessId/orders/couriers/steadfast", ...write, requirePermission("*"), ordersAdminController.configureSteadfast);
router.post("/api/businesses/:businessId/orders/couriers/steadfast/webhook-token", ...write, requirePermission("*"), ordersAdminController.rotateSteadfastWebhook);
router.post(steadfastWebhookRoute, ordersAdminController.receiveSteadfastWebhook);
router.post(`${orderId}/couriers/steadfast/book`, ...write, requirePermission("orders.ship"), ordersAdminController.bookSteadfast);
router.post(`${orderId}/couriers/steadfast/refresh`, ...write, requirePermission("orders.manage_shipping"), ordersAdminController.refreshSteadfast);
router.post(`${orderId}/couriers/steadfast/return`, ...write, requirePermission("orders.view"), requirePermission("sales.return"),
  ordersAdminController.recordSteadfastReturn);

router.get(
  "/api/businesses/:businessId/orders",
  ...read,
  requirePermission("orders.view"),
  ordersAdminController.getOrders,
);
router.get("/api/businesses/:businessId/orders/exceptions",...read,requirePermission("orders.view"),exceptions);
router.post(`${orderId}/exceptions`,...write,requirePermission("orders.view"),requirePermission("orders.mark_paid"),requirePermission("sales.return"),handleException);
router.get(`${orderId}/branch-stock`,...read,requirePermission("orders.view"),stockByBranch);
// Registered BEFORE /orders/:orderId so "summary" is not parsed as an id.
router.get(
  "/api/businesses/:businessId/orders/summary",
  ...read,
  requirePermission("orders.view"),
  ordersAdminController.getOrderSummary,
);
// Assignee picker — registered BEFORE /orders/:orderId as well. Deliberately
// NOT users.view-gated: the picker needs names, orders.assign is the authority.
router.get(
  "/api/businesses/:businessId/orders/assignable-staff",
  ...read,
  requirePermission("orders.assign"),
  ordersAdminController.getAssignableStaff,
);
router.get(
  "/api/businesses/:businessId/orders/:orderId",
  ...read,
  requirePermission("orders.view"),
  ordersAdminController.getOrder,
);
router.post(
  `${orderId}/fulfillment`,
  ...write,
  requirePermission("orders.process"),
  ordersAdminController.setFulfillmentStatus,
);
router.post(
  `${orderId}/mark-paid`,
  ...write,
  requirePermission("orders.mark_paid"),
  ordersAdminController.markPaid,
);

// Workflow (module two §6)
router.post(`${orderId}/confirm`, ...write, requirePermission("orders.confirm"), ordersAdminController.confirmOrder);
router.post(
  `${orderId}/start-processing`,
  ...write,
  requirePermission("orders.process"),
  ordersAdminController.startProcessing,
);
router.post(`${orderId}/cancel`, ...write, requirePermission("orders.cancel"), ordersAdminController.cancelOrder);
router.get(`${orderId}/timeline`, ...read, requirePermission("orders.view"), ordersAdminController.getTimeline);
router.get(
  `${orderId}/fulfillment`,
  ...read,
  requirePermission("orders.view"),
  ordersAdminController.getFulfillment,
);
router.get(
  `${orderId}/packaging-defaults`,
  ...read,
  requirePermission("orders.view"),
  ordersAdminController.getPackagingDefaults,
);
router.post(
  `${orderId}/packages`,
  ...write,
  requirePermission("orders.pack"),
  ordersAdminController.createPackage,
);
router.patch(
  `${orderId}/packages/:packageId`,
  ...write,
  requirePermission("orders.pack"),
  ordersAdminController.patchPackage,
);
router.delete(
  `${orderId}/packages/:packageId`,
  ...write,
  requirePermission("orders.pack"),
  ordersAdminController.removePackage,
);
router.post(
  `${orderId}/ready-to-ship`,
  ...write,
  requirePermission("orders.ready_to_ship"),
  ordersAdminController.readyToShip,
);
router.post(`${orderId}/ship`, ...write, requirePermission("orders.ship"), ordersAdminController.ship);
router.patch(
  `${orderId}/shipment`,
  ...write,
  requirePermission("orders.manage_shipping"),
  ordersAdminController.patchShipment,
);
router.post(`${orderId}/deliver`, ...write, requirePermission("orders.deliver"), ordersAdminController.deliver);
router.post(`${orderId}/ready-for-pickup`, ...write, requirePermission("orders.ready_to_ship"), ordersAdminController.readyForPickup);
router.post(`${orderId}/confirm-pickup`, ...write, requirePermission("orders.deliver"), requirePermission("orders.mark_paid"), ordersAdminController.collectPickup);

// Assignment (Flexible Operating Model Phase 3, migration 0088): the
// assignee must be an active member; every change writes a timeline event.
router.post(
  `${orderId}/assign`,
  ...write,
  requirePermission("orders.assign"),
  ordersAdminController.assignOrder,
);
router.delete(
  `${orderId}/assign`,
  ...write,
  requirePermission("orders.assign"),
  ordersAdminController.unassignOrder,
);

// Failed delivery: shipment -> failed (money/stock untouched); redelivery is
// PATCH /shipment + deliver, or a return.
router.post(
  `${orderId}/delivery-failed`,
  ...write,
  requirePermission("orders.manage_shipping"),
  ordersAdminController.deliveryFailed,
);

export default router;
