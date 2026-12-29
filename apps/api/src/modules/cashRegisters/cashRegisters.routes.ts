import express from "express";
import * as cashRegistersController from "./cashRegisters.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requireTerminalContext } from "../../middleware/terminalContext.js";
import { requirePermission } from "../../middleware/permissions.js";
import { requireSurfaceModes } from "../../middleware/storefront.js";

const router = express.Router();
// Registers/drawers are a physical-surface concept: blocked (403
// SURFACE_NOT_ACTIVE) for online-only businesses even via direct API calls.
const surface = requireSurfaceModes(
  ["physical_only", "omnichannel"],
  "Cash registers are not active for an online-only business. Switch the operating model in Settings → Business Operations.",
);
// Register operations are location-scoped: the X-Location-Id header (or the
// business default) is validated against membership + assignment.
const locationRead = [
  requireAuth,
  requireBusinessContext(),
  surface,
  requireLocationAccess(),
] as const;
// Writes resolve the optional X-Terminal-Id header — opening a session from
// a bound terminal records that terminal on the drawer session (and a
// revoked terminal cannot open one at all). requireFullAccess is the
// SUBSCRIPTION gate; the requirePermission calls are the RBAC authority
// checks (Phase 1: previously these routes had NO permission check — any
// full-access member could open/close/move cash regardless of role).
const locationWrite = [
  ...locationRead,
  requireTerminalContext(),
  requireFullAccess,
] as const;
const manage = [
  ...locationWrite,
  requirePermission("cash_register.manage"),
] as const;

router.get("/api/registers", ...locationRead, cashRegistersController.getRegisters);
router.post("/api/registers", ...manage, cashRegistersController.postRegister);
router.patch("/api/registers/:registerId", ...manage, cashRegistersController.patchRegister);
router.post(
  "/api/registers/:registerId/open",
  ...locationWrite,
  requirePermission("cash_register.open"),
  cashRegistersController.postRegisterOpen,
);

// Denomination sheet: cashiers read the config to count with; changing it is
// register management.
router.get(
  "/api/registers/denominations",
  ...locationRead,
  requirePermission("cash_register.view"),
  cashRegistersController.getDenominations,
);
router.put(
  "/api/registers/denominations",
  ...manage,
  cashRegistersController.putDenominations,
);

// Session routes are user-scoped (no X-Location-Id requirement): the
// service enforces that only the session owner (or the owner account)
// operates a session. Reads require the register-view authority.
// WB-03 (scoped per C3-006): only cash-movement/reopen/confirm-drop are
// physical-surface operations — CLOSE and RECONCILE stay mode-neutral so a
// pre-existing open session can always be wound down after a switch to
// online_only (gating close would strand the drawer forever).
const sessionRead = [
  requireAuth,
  requireBusinessContext(),
  requirePermission("cash_register.view"),
] as const;
const sessionWrite = [...sessionRead, requireFullAccess] as const;
const sessionPhysicalWrite = [
  ...sessionRead,
  requireSurfaceModes(
    ["physical_only", "omnichannel"],
    "Cash registers are not active for an online-only business. Switch the operating model in Settings → Business Operations.",
  ),
  requireFullAccess,
] as const;

router.get("/api/sessions/current", ...sessionRead, requireLocationAccess(), requireTerminalContext(), cashRegistersController.getCurrentSessionHandler);
// Register summaries feed the reports hub — financial report scope.
router.get(
  "/api/reports/registers",
  requireAuth,
  requireBusinessContext(),
  requirePermission("reports.financial.view"),
  cashRegistersController.getRegisterSessionReportHandler,
);
router.get("/api/sessions/:sessionId", ...sessionRead, cashRegistersController.getSessionHandler);
router.get("/api/sessions/:sessionId/counts", ...sessionRead,
  requirePermission("cash_register.manage"), cashRegistersController.getReportCountHistory);
router.get("/api/registers/closed-count-reviews", ...locationRead, requirePermission("cash_register.view"),
  requirePermission("cash_register.manage"), cashRegistersController.getClosedRegisterReviews);
router.post(
  "/api/sessions/:sessionId/cash-movement",
  // C3-006: physical-surface operation — gated; close/reconcile below stay
  // mode-neutral so a pre-existing open session can be wound down.
  ...sessionPhysicalWrite,
  requirePermission("cash_movement.create"),
  cashRegistersController.postCashMovement,
);
router.post(
  "/api/sessions/:sessionId/close",
  ...sessionWrite,
  requirePermission("cash_register.close"),
  cashRegistersController.postCloseSession,
);
router.post(
  "/api/sessions/:sessionId/reconcile",
  ...sessionWrite,
  requirePermission("cash_register.close"),
  cashRegistersController.postReconcile,
);
router.post("/api/sessions/:sessionId/recounts", ...sessionWrite, requirePermission("cash_register.manage"), cashRegistersController.postRecount);
router.post("/api/sessions/:sessionId/counts/:countId/verify", ...sessionWrite, requirePermission("cash_register.manage"), cashRegistersController.postVerifyCount);
router.post(
  "/api/sessions/:sessionId/reopen",
  // Reopen starts a new physical-shift window — gated like cash-movement.
  ...sessionPhysicalWrite,
  requirePermission("cash_register.close"),
  cashRegistersController.postReopen,
);
router.post(
  "/api/sessions/:sessionId/transactions/:transactionId/confirm-drop",
  // Confirms a drawer→safe drop — physical cash handling, gated.
  ...sessionPhysicalWrite,
  requirePermission("cash_register.manage"),
  cashRegistersController.postConfirmDrop,
);

export default router;
