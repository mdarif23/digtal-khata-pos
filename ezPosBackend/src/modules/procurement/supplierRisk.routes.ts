import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { catalogId } from "./supplierCatalog.schema.js";
import { readSupplierFinance, setSupplierCreditLimit } from "./supplierFinance.service.js";
import { createSupplierIssue, issueTransitionInput, listSupplierIssues, moneyInput, newIssueInput, supplierIssueHistory, transitionSupplierIssue } from "./supplierIssues.service.js";
import { checkSupplierRisk, getSupplierRisk, saveSupplierRiskSettings } from "./supplierRisk.service.js";

const router = Router();
const root = "/api/procurement/suppliers/:supplierId";
const authenticated = [requireAuth, requireBusinessContext(), requireLocationAccess()] as const;
const procurement = [...authenticated, requirePermission("purchases.view")] as const;
const finance = [...authenticated, requirePermission("suppliers.view_ledger")] as const;
const issues = [...procurement, requirePermission("suppliers.view_issues")] as const;
const manageRisk = [...procurement, requireFullAccess, requirePermission("suppliers.manage_risk")] as const;
const manageIssues = [...issues, requireFullAccess, requirePermission("suppliers.manage_issues")] as const;
const id = z.string().regex(/^\d+$/).transform(Number).pipe(catalogId);
const page = z.coerce.number().int().min(1).max(10000).default(1);
const period = z.strictObject({ from: z.iso.date().optional(), to: z.iso.date().optional() });
const riskSettings = z.strictObject({
  enabled: z.boolean(), concentrationPercent: z.number().int().min(1).max(100), creditWarningPercent: z.number().int().min(1).max(100),
});

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid supplier request.");
  return result.data;
}

function scope(req: Request) {
  return { businessId: getBusinessId(req), locationId: getLocationId(req),
    supplierId: parse(id, req.params.supplierId), actorUserId: req.user!.id };
}

function riskAccess(req: Request) {
  const payments = callerHasPermission(req, "suppliers.view_ledger");
  return { payments, credit: payments && callerHasPermission(req, "suppliers.manage_credit"), issues: callerHasPermission(req, "suppliers.view_issues") };
}

function reply(res: Response, data: unknown, status = 200) {
  return res.status(status).set("Cache-Control", "private, no-store").json({ success: true, data });
}

router.get(`${root}/finance`, ...finance, async (req, res) => {
  try {
    const data = await db.transaction((tx) => readSupplierFinance(tx, scope(req), riskAccess(req).credit),
      { isolationLevel: "repeatable read", accessMode: "read only" });
    return reply(res, data);
  } catch (error) { return sendSafeError(res, error, "Unable to get supplier finances."); }
});

router.put(`${root}/credit-limit`, ...finance, requireFullAccess, requirePermission("suppliers.manage_credit"), async (req, res) => {
  try {
    const input = parse(z.strictObject({ amount: moneyInput.nullable(), reason: z.string().trim().min(3).max(500) }), req.body);
    return reply(res, await setSupplierCreditLimit(scope(req), input.amount, input.reason));
  } catch (error) { return sendSafeError(res, error, "Unable to save the supplier credit limit."); }
});

router.get(`${root}/risk`, ...procurement, async (req, res) => {
  try {
    return reply(res, await getSupplierRisk(scope(req), riskAccess(req), parse(period, req.query)));
  } catch (error) { return sendSafeError(res, error, "Unable to get supplier dependency and risks."); }
});

router.put(`${root}/risk/settings`, ...manageRisk, async (req, res) => {
  try {
    return reply(res, await saveSupplierRiskSettings(scope(req), parse(riskSettings, req.body)));
  } catch (error) { return sendSafeError(res, error, "Unable to save supplier risk settings."); }
});

router.post(`${root}/risk/check`, ...manageRisk, async (req, res) => {
  try {
    return reply(res, await checkSupplierRisk(scope(req), riskAccess(req)));
  } catch (error) { return sendSafeError(res, error, "Unable to run the supplier risk check."); }
});

router.get(`${root}/issues`, ...issues, async (req, res) => {
  try {
    return reply(res, await listSupplierIssues(scope(req), parse(page, req.query.page), callerHasPermission(req, "suppliers.manage_issues")));
  } catch (error) { return sendSafeError(res, error, "Unable to list supplier issues."); }
});

router.post(`${root}/issues`, ...manageIssues, async (req, res) => {
  try {
    const { issue, replayed } = await createSupplierIssue(scope(req), parse(newIssueInput, req.body));
    return reply(res, { id: issue.id, replayed }, replayed ? 200 : 201);
  } catch (error) { return sendSafeError(res, error, "Unable to record the supplier issue."); }
});

router.post(`${root}/issues/:issueId/events`, ...manageIssues, async (req, res) => {
  try {
    const { id: issueId, version, status } = await transitionSupplierIssue(scope(req), parse(id, req.params.issueId), parse(issueTransitionInput, req.body));
    return reply(res, { id: issueId, version, status }, 201);
  } catch (error) { return sendSafeError(res, error, "Unable to update the supplier issue."); }
});

router.get(`${root}/issues/:issueId/events`, ...issues, async (req, res) => {
  try {
    return reply(res, await supplierIssueHistory(scope(req), parse(id, req.params.issueId), parse(page, req.query.page)));
  } catch (error) { return sendSafeError(res, error, "Unable to load the supplier issue history."); }
});

export default router;
