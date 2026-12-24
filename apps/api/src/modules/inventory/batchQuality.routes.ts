import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getAssignedLocationScope, resolveReportLocationScope } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { activateManufacturerLotRecall, applyBatchQuality } from "./batchQuality.service.js";
import { readBatchTrace } from "./batchTrace.service.js";
import { batchReview, reviewInput } from "./batchReviews.js";
import { recoveryReport } from "./batchRecovery.js";
import { changeMarkdown, markdownReview } from "./batchMarkdown.service.js";

const router = Router();
const read = [requireAuth, requireBusinessContext()] as const;
const id = z.coerce.number().int().positive().max(2_147_483_647);
const requestFields = { reason: z.string().trim().min(3).max(500), requestKey: z.uuid().transform((value) => value.toLowerCase()) };
const qualityInput = z.strictObject({
  ...requestFields,
  action: z.enum(["quarantine", "release", "dispose"]),
  quantity: z.number().finite().positive().max(1_000_000_000),
  caseId: id.optional(),
  serialNumber: z.string().trim().min(1).max(100).optional(),
}).refine((input) => input.action !== "quarantine" || input.caseId === undefined);

router.get("/api/reports/inventory/batches/:batchId", ...read, requirePermission("reports.inventory.view"), async (req, res) => {
  const params = z.object({ batchId: id }).safeParse(req.params);
  const page = z.coerce.number().int().min(1).max(10_000).default(1).safeParse(req.query.page);
  if (!params.success || !page.success) {
    res.status(400).json({ message: "Invalid batch or page." });
    return;
  }
  try {
    const data = await readBatchTrace(getBusinessId(req), params.data.batchId, await resolveReportLocationScope(req),
      callerHasPermission(req, "products.view_cost"), page.data);
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load batch history.");
  }
});

router.post("/api/inventory/batches/:batchId/quality", ...read, requireFullAccess, async (req, res) => {
  const batch = id.safeParse(req.params.batchId);
  const input = qualityInput.safeParse(req.body);
  if (!batch.success || !input.success) {
    res.status(400).json({ message: "Provide a valid quality action, quantity, reason, and request key." });
    return;
  }
  try {
    const permission = input.data.action === "quarantine" ? "inventory.adjust" : "inventory.approve_adjustment";
    if (!callerHasPermission(req, permission)) throw new ForbiddenError("You do not have permission for this batch action.");
    const data = await applyBatchQuality(getBusinessId(req), req.user!.id, batch.data,
      await resolveReportLocationScope(req), input.data);
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to record the batch action.");
  }
});

router.post("/api/inventory/manufacturer-lots/:lotId/recall", ...read, requireFullAccess,
  requirePermission("inventory.approve_adjustment"), async (req, res) => {
    const lot = id.safeParse(req.params.lotId);
    const input = z.strictObject(requestFields).safeParse(req.body);
    if (!lot.success || !input.success) {
      res.status(400).json({ message: "Provide a manufacturer lot, reason, and request key." });
      return;
    }
    try {
      if ((await getAssignedLocationScope(req)) !== null) throw new ForbiddenError("A lot recall requires business-wide access.");
      const data = await activateManufacturerLotRecall(getBusinessId(req), req.user!.id, lot.data, input.data.reason, input.data.requestKey);
      res.json({ success: true, data });
    } catch (error) {
      sendSafeError(res, error, "Unable to activate the recall.");
    }
  });

const markdownPath = "/api/inventory/batches/:batchId/markdowns";
router.get(markdownPath, ...read, requirePermission("reports.inventory.view"), requirePermission("pricing.view"), async (req, res) => {
  try {
    const batch = id.safeParse(req.params.batchId);
    if (!batch.success) { res.status(400).json({ message: "Invalid batch." }); return; }
    const data = await markdownReview(getBusinessId(req), batch.data, await resolveReportLocationScope(req),
      callerHasPermission(req, "products.view_cost") && callerHasPermission(req, "reports.sales.view") && callerHasPermission(req, "finance.profit.view"));
    res.json({ success: true, data });
  } catch (error) { sendSafeError(res, error, "Unable to read batch offers."); }
});

const markdownInput = z.union([
  z.strictObject({ action: z.literal("propose"), price: z.number().positive().max(999999999).multipleOf(0.01),
    startsOn: z.iso.date(), endsOn: z.iso.date(), reason: requestFields.reason }),
  z.strictObject({ action: z.enum(["approve", "reject", "cancel"]), id }),
]);
router.post(markdownPath, ...read, requireFullAccess, requirePermission("reports.inventory.view"),
  requirePermission("pricing.view"), async (req, res) => {
    const batch = id.safeParse(req.params.batchId);
    const input = markdownInput.safeParse(req.body);
    if (!batch.success || !input.success) { res.status(400).json({ message: "Invalid batch offer or review." }); return; }
    try {
      if (!callerHasPermission(req, input.data.action === "propose" ? "pricing.product.manage" : "pricing.manage")) {
        throw new ForbiddenError("You do not have permission for this pricing action.");
      }
      const data = await changeMarkdown(getBusinessId(req), req.user!.id, batch.data, await resolveReportLocationScope(req), input.data);
      res.json({ success: true, data });
    } catch (error) { sendSafeError(res, error, "Unable to change batch offer."); }
  });

const reviewPath = "/api/inventory/batches/:batchId/reviews";
for (const method of ["get", "post"] as const) {
  router[method](reviewPath, ...read, ...(method === "post" ? [requireFullAccess] : []),
    requirePermission("reports.inventory.view"), async (req, res) => {
      try {
        const batch = id.safeParse(req.params.batchId);
        const input = method === "post" ? reviewInput.safeParse(req.body) : null;
        if (!batch.success || (input && !input.success)) {
          res.status(400).json({ message: "Check the batch, review action, reason and quantities." }); return;
        }
        const recall = (await getAssignedLocationScope(req)) === null && callerHasPermission(req,"inventory.approve_adjustment")
          && callerHasPermission(req,"customers.view") && callerHasPermission(req,"reports.sales.view");
        const claims = callerHasPermission(req,"purchases.return") && callerHasPermission(req,"purchases.view");
        if ((!claims && !recall) || (input && (["claim","withdraw"].includes(input.data.kind) ? !claims : !recall)))
          throw new ForbiddenError("You do not have access to this workflow.");
        const data = await batchReview(getBusinessId(req),batch.data,await resolveReportLocationScope(req),
          recall,claims,callerHasPermission(req,"products.view_cost"),req.user!.id,input?.data);
        res.json({ success:true,data });
      } catch (error) { sendSafeError(res,error,"Unable to process this batch review."); }
    });
}
router.get("/api/inventory/batch-recovery", ...read, requirePermission("reports.inventory.view"),
  requirePermission("products.view_cost"), requirePermission("reports.sales.view"), requirePermission("finance.profit.view"),
  requirePermission("purchases.view"), async (req,res) => {
    try {
      res.json({success:true,data:await recoveryReport(getBusinessId(req),await resolveReportLocationScope(req))});
    } catch(error) { sendSafeError(res,error,"Unable to load batch recovery."); }
  });

export default router;
