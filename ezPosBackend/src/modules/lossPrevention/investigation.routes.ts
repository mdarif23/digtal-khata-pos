import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getAssignedLocationScope } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { safeCsvCell } from "../../utils/csv.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { downloadCaseFile, fileReservation, listCaseFiles, registerCaseFile, reserveCaseFile, withdrawCaseFile } from "./investigation.evidence.js";
import {
  attachCaseAlert, attachCaseSource, caseAction, caseCreate, caseFilters, caseFinancialAction, caseId, caseLinkAlert, caseLinkSource,
  changeInvestigation, createInvestigation, exportCaseReport, getInvestigationDetails, listCaseLinks, listCaseReviewers, listInvestigations, recordCaseAmount, viewCaseReceipt,
} from "./investigation.service.js";
import type { CaseAccess } from "./investigation.sources.js";

const router = Router();
const path = "/api/loss-prevention/cases";
const read = [requireAuth, requireBusinessContext(), requirePermission("audit.view"), requirePermission("loss_prevention.case_view")] as const;
const write = [...read, requireFullAccess, requirePermission("loss_prevention.case_manage")] as const;

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid investigation request.");
  return parsed.data;
}

async function access(req: Request): Promise<CaseAccess> {
  return { businessId: getBusinessId(req), actorId: req.user!.id, locationIds: await getAssignedLocationScope(req), permissions: req.membership!.permissions };
}

function sendCaseError(res: Response, error: unknown, message: string) {
  if (error instanceof BadRequestError || error instanceof ConflictError || error instanceof ForbiddenError ||
    error instanceof NotFoundError || error instanceof UnauthorizedError) return sendSafeError(res, error, message);
  // Drizzle errors can embed confidential note text, document names and other SQL parameters.
  console.error("Investigation request failed", { error: error instanceof Error ? error.name : "unknown" });
  return res.status(500).json({ success: false, message });
}

function handle(operation: (scope: CaseAccess, req: Request) => Promise<unknown>, status = 200) {
  return async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const data = await operation(await access(req), req);
      return res.status(status).json({ data });
    } catch (error) {
      return sendCaseError(res, error, "Unable to complete the investigation request.");
    }
  };
}

const target = (req: Request) => parse(caseId, req.params.id);
const file = (req: Request) => parse(caseId, req.params.fileId);

router.get(path, ...read, handle((scope, req) => listInvestigations(scope, parse(caseFilters, req.query))));
router.get(`${path}/export`, ...read, requirePermission("audit.export"), async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const rows = await exportCaseReport(await access(req), parse(caseFilters, req.query));
    const columns = ["Case", "Title", "Location ID", "Incident date", "Category", "Status", "Outcome", "Potential exposure (BDT estimate)",
      "Prevented exposure (BDT estimate)", "Confirmed loss (BDT)", "Recoveries (BDT)", "Net confirmed loss (BDT)"];
    const body = rows.map((row) => [`LP-${row.id}`, row.title, row.locationId, row.incidentDate, row.category, row.status, row.outcome,
      row.potentialExposure, row.preventedExposure, row.confirmedLoss, row.recovered, row.netConfirmedLoss].map(safeCsvCell).join(","));
    res.setHeader("Content-Disposition", 'attachment; filename="loss-prevention-cases.csv"');
    return res.type("text/csv").send([columns.join(","), ...body].join("\r\n"));
  } catch (error) {
    return sendCaseError(res, error, "Unable to export the case report.");
  }
});
router.post(path, ...write, handle((scope, req) => createInvestigation(scope, parse(caseCreate, req.body)), 201));
router.get(`${path}/:id`, ...read, handle((scope, req) => getInvestigationDetails(scope, target(req))));
router.get(`${path}/:id/reviewers`, ...read, requirePermission("loss_prevention.case_manage"), handle((scope, req) => listCaseReviewers(scope, target(req))));
router.post(`${path}/:id/actions`, ...write, handle((scope, req) => changeInvestigation(scope, target(req), parse(caseAction, req.body))));
router.get(`${path}/:id/links`, ...read, handle((scope, req) => listCaseLinks(scope, target(req))));
router.get(`${path}/:id/sources/:linkId/receipt`, ...read, handle((scope, req) => viewCaseReceipt(scope, target(req), parse(caseId, req.params.linkId))));
router.post(`${path}/:id/alerts`, ...write, handle((scope, req) => attachCaseAlert(scope, target(req), parse(caseLinkAlert, req.body))));
router.post(`${path}/:id/sources`, ...write, handle((scope, req) => attachCaseSource(scope, target(req), parse(caseLinkSource, req.body))));
router.post(`${path}/:id/amounts`, ...write, handle((scope, req) => recordCaseAmount(scope, target(req), parse(caseFinancialAction, req.body))));
router.get(`${path}/:id/evidence`, ...read, handle((scope, req) => listCaseFiles(scope, target(req))));
router.post(`${path}/:id/evidence`, ...write, handle((scope, req) => reserveCaseFile(scope, target(req), parse(fileReservation, req.body)), 201));
router.post(`${path}/:id/evidence/:fileId/register`, ...write, handle((scope, req) => registerCaseFile(scope, target(req), file(req))));
router.post(`${path}/:id/evidence/:fileId/download`, ...read, handle((scope, req) => downloadCaseFile(scope, target(req), file(req))));
router.delete(`${path}/:id/evidence/:fileId`, ...write, handle((scope, req) => withdrawCaseFile(scope, target(req), file(req))));

export default router;
