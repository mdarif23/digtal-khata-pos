import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessContext } from "../../middleware/business.js";
import { requireAllPermissions, requirePermission } from "../../middleware/permissions.js";
import * as controller from "./auditLog.controller.js";
import preventionAlertsRouter from "../lossPrevention/alerts.routes.js";
import investigationRouter from "../lossPrevention/investigation.routes.js";

const router = express.Router();

// Phase 1: the centralized audit view is permission-gated server-side —
// users without audit.view never reach the data (master prompt F12-E).
const read = [
  requireAuth,
  requireBusinessContext(),
  requirePermission("audit.view"),
] as const;
const exporter = [
  requireAuth,
  requireBusinessContext(),
  requirePermission("audit.export"),
] as const;

router.get("/api/audit-log", ...read, controller.getAuditLog);
router.get("/api/audit-log/sales-exceptions", ...read, controller.getSalesExceptionSummary);
router.get("/api/loss-prevention/rules", ...read, controller.getDetectionRules);
router.get("/api/loss-prevention/employee-exceptions", ...read,
  requireAllPermissions(["loss_prevention.review", "sales.view", "users.view"]), controller.getEmployeeExceptions);
router.post("/api/loss-prevention/rules/preview", ...read, controller.previewDetection);
router.get("/api/audit-log/export", ...exporter, controller.getAuditLogExport);
router.use(preventionAlertsRouter);
router.use(investigationRouter);

export default router;
