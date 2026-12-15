import express from "express";
import * as stockTransfersController from "./stockTransfers.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { requirePermission } from "../../middleware/permissions.js";
import { requireFeature } from "../../middleware/entitlements.js";

const router = express.Router();
const read = [
  requireAuth,
  requireBusinessContext(),
  requirePermission("inventory.transfer"),
] as const;
const write = [...read, requireFullAccess] as const;
// Transfers exist only for multi-location businesses; plans without the
// multiLocation entitlement cannot create them (viewing stays possible for
// history preserved from before a downgrade).
const transferWrite = [...write, requireFeature("multiLocation")] as const;

// Location access is enforced per-transfer inside the service: the source
// location for shipping, the destination for receiving, both for drafts —
// transfers are inherently cross-location, so the single X-Location-Id
// chain does not apply here.
router.get("/api/stock-transfers", ...read, stockTransfersController.getTransfers);
router.get("/api/stock-transfers/lanes", ...read, requirePermission("locations.manage"), requirePermission("products.view_cost"), stockTransfersController.getTransferLanes);
router.get("/api/stock-transfers/performance", ...read, stockTransfersController.getTransferPerformance);
router.put("/api/stock-transfers/lanes", ...transferWrite, requirePermission("locations.manage"), requirePermission("products.view_cost"), stockTransfersController.putTransferLane);
router.get("/api/stock-transfers/replenishment-warehouses", ...transferWrite, stockTransfersController.getReplenishmentWarehouses);
router.get("/api/stock-transfers/:transferId", ...read, stockTransfersController.getTransfer);
router.get("/api/stock-transfers/:transferId/expenses", ...read, requirePermission("expenses.view"), stockTransfersController.getExpensesForTransfer);
router.post("/api/stock-transfers/:transferId/expenses", ...write, requirePermission("expenses.edit"), stockTransfersController.postTransferExpense);
router.post("/api/stock-transfers", ...transferWrite, stockTransfersController.postTransfer);
router.post("/api/stock-transfers/:transferId/authorize", ...transferWrite, requirePermission("inventory.transfer_approve"), stockTransfersController.postTransferAuthorize);
router.post("/api/stock-transfers/:transferId/ship", ...transferWrite, stockTransfersController.postTransferShip);
router.post("/api/stock-transfers/:transferId/pick", ...transferWrite, stockTransfersController.postTransferPick);
router.post("/api/stock-transfers/:transferId/reverse", ...transferWrite,
  requirePermission("inventory.transfer_approve"), stockTransfersController.postTransferReversal);
// Receiving is limited to stock already dispatched, including after a plan downgrade.
router.post("/api/stock-transfers/:transferId/receive", ...read, stockTransfersController.postTransferReceive);
router.post("/api/stock-transfers/:transferId/exceptions/:exceptionId/write-off", ...read,
  requirePermission("inventory.approve_adjustment"), stockTransfersController.postTransferExceptionWriteOff);
router.post("/api/stock-transfers/:transferId/exceptions/:exceptionId/recover", ...read,
  requirePermission("inventory.approve_adjustment"), stockTransfersController.postTransferExceptionRecovery);
router.post("/api/stock-transfers/:transferId/cancel", ...read, stockTransfersController.postTransferCancel);

export default router;
