import express, { type Request, type Response } from "express";
import { z } from "zod";
import * as purchasesController from "./purchases.controller.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
  getBusinessId,
} from "../../middleware/business.js";
import { getAssignedLocationScope, getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import { BadRequestError } from "../../utils/handleError.js";
import { createSupplierInvoice, listSupplierInvoices, recordSupplierInvoiceDueDate, reviewSupplierInvoice, supplierInvoiceInput } from "./supplierInvoices.service.js";

const router = express.Router();
// Location-aware: the X-Location-Id header (or the business default) is
// validated against membership + assignment before any handler runs.
const read = [
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
] as const;
const write = [...read, requireFullAccess] as const;

const positiveId = z.coerce.number().int().positive();
const invoiceReviewInput = z.strictObject({ reason: z.string().trim().min(3).max(500), approvalToken: z.string().regex(/^[0-9a-f]{48}$/).optional() });
const invoicesPath = "/api/purchases/:id/supplier-invoices";

function invoiceHandler(action: "list" | "create" | "review" | "void") {
  return async (req: Request, res: Response) => {
    try {
      const purchaseId = positiveId.safeParse(req.params.id);
      if (!purchaseId.success) throw new BadRequestError("Invalid purchase ID.");
      const scope = { businessId: getBusinessId(req), actorId: req.user!.id, locationIds: await getAssignedLocationScope(req) };
      if (action === "list") return res.json({ data: await listSupplierInvoices(scope, purchaseId.data) });
      if (action === "create") {
        const input = supplierInvoiceInput.safeParse(req.body);
        if (!input.success) return res.status(400).json({ message: "Invalid supplier invoice.", errors: input.error.flatten() });
        return res.status(201).json({ data: await createSupplierInvoice(scope, purchaseId.data, input.data) });
      }
      const invoiceId = positiveId.safeParse(req.params.invoiceId);
      const input = invoiceReviewInput.safeParse(req.body);
      if (!invoiceId.success || !input.success) throw new BadRequestError("Invalid invoice review or reason.");
      const { reason, approvalToken } = input.data;
      return res.json({ data: await reviewSupplierInvoice(scope, purchaseId.data, invoiceId.data, reason, approvalToken, action === "void") });
    } catch (error) {
      return sendSafeError(res, error, "Unable to process the supplier invoice.");
    }
  };
}

router.get(invoicesPath, ...read, requirePermission("purchases.view"), invoiceHandler("list"));
router.post(invoicesPath, ...write, requirePermission("purchases.edit"), invoiceHandler("create"));
router.post(`${invoicesPath}/:invoiceId/review`, ...write, requirePermission("purchases.edit"), invoiceHandler("review"));
router.post(`${invoicesPath}/:invoiceId/void`, ...write, requirePermission("purchases.edit"), invoiceHandler("void"));
router.put(`${invoicesPath}/:invoiceId/due-date`, ...write, requirePermission("suppliers.edit"), requirePermission("suppliers.view_ledger"), async (req, res) => {
  try {
    const purchaseId = positiveId.safeParse(req.params.id);
    const invoiceId = positiveId.safeParse(req.params.invoiceId);
    const input = z.strictObject({ dueDate: z.iso.date().nullable(), evidence: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!purchaseId.success || !invoiceId.success || !input.success) throw new BadRequestError("Enter a due date and its supporting evidence.");
    const scope = { businessId: getBusinessId(req), actorId: req.user!.id, locationIds: [getLocationId(req)] };
    const data = await recordSupplierInvoiceDueDate(scope, purchaseId.data, invoiceId.data, input.data.dueDate, input.data.evidence);
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to record the invoice due date.");
  }
});

router.post(
  "/api/purchases",
  ...write,
  requirePermission("purchases.create"),
  purchasesController.createPurchase,
);
router.get(
  "/api/purchases",
  ...read,
  requirePermission("purchases.view"),
  purchasesController.getPurchasesSummary,
);
router.get(
  "/api/purchases/items",
  ...read,
  requirePermission("purchases.view"),
  purchasesController.getPurchasesItems,
);
// NOTE: the numeric guard falls through with next("route") so literal
// sibling segments mounted by other routers (/api/purchases/return-items)
// still match — Express 5 path-to-regexp does not support `:id(\\d+)`.
// Aggregated purchase-list summary (Phase 4): one grouped query carrying
// item quantity aggregates + server-authoritative receiving/return status.
router.get(
  "/api/purchases/list",
  ...read,
  requirePermission("purchases.view"),
  purchasesController.getPurchasesList,
);
router.get(
  "/api/purchases/:id",
  ...read,
  requirePermission("purchases.view"),
  (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id))) {
      return next("route");
    }
    return purchasesController.getPurchaseDetail(req, res);
  },
);
// Receiving configuration (over-receiving tolerance). Reads use the
// receive-level gate; updates are owner/edit-level financial config.
router.get(
  "/api/purchases/receiving-settings",
  ...read,
  requirePermission("purchases.receive"),
  purchasesController.getReceivingSettingsHandler,
);
router.put(
  "/api/purchases/receiving-settings",
  ...write,
  requirePermission("purchases.edit"),
  purchasesController.updateReceivingSettingsHandler,
);
// Short-receiving resolution (Phase 3): cancel / receive-later /
// backordered decisions on a purchase's outstanding quantities. Financial
// (cancellation reduces the payable) — purchases.edit gate.
router.post(
  "/api/purchases/:id/outstanding-resolution",
  ...write,
  requirePermission("purchases.edit"),
  purchasesController.resolveOutstanding,
);
// Rejection resolution + discrepancy audit trail (Phase 4). Resolving is
// a recorded decision only — credits/payments are never auto-created.
router.get(
  "/api/purchases/:id/discrepancies",
  ...read,
  requirePermission("purchases.view"),
  purchasesController.getDiscrepancies,
);
router.post(
  "/api/purchases/:id/discrepancies/:discrepancyId/resolve",
  ...write,
  requirePermission("purchases.edit"),
  purchasesController.resolveDiscrepancy,
);
router.post(
  "/api/purchases/receive",
  ...write,
  requirePermission("purchases.receive"),
  purchasesController.createReceivePurchase,
);
export default router;
