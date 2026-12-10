import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { catalogId } from "./supplierCatalog.schema.js";
import { supplierIntelligenceDashboard, supplierNegotiationReport } from "./procurementIntelligence.dashboard.js";
import { compareSavingsOpportunities, notifySavingsOpportunity, opportunityInput } from "./procurementIntelligence.opportunities.js";
import { approveSavingsBaseline, readSavingsReport, savingsBaselineOptions } from "./procurementSavings.service.js";

const router = Router();
const root = "/api/procurement/intelligence";
const read = [requireAuth, requireBusinessContext(), requireLocationAccess(), requirePermission("purchases.view")] as const;
const write = [...read, requireFullAccess, requirePermission("purchases.edit")] as const;
const reportLimit = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => String(req.user!.id),
});
const pathId = z.string().regex(/^\d+$/).transform(Number).pipe(catalogId);
const dateFilter = z.strictObject({ from: z.iso.date().optional(), to: z.iso.date().optional() });
const reportFilter = dateFilter.extend({
  supplierId: pathId.optional(),
  status: z.enum(["realized", "pending", "review"]).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
const money = z.string().regex(/^\d{1,12}\.\d{2}$/);
const approveInput = z.strictObject({
  purchaseId: catalogId, sourceItemId: catalogId,
  baselineAmount: money, plannedAmount: money,
  category: z.enum(["supplier_switch", "negotiated_price", "transportation", "other_acquisition"]),
  reason: z.string().trim().min(3).max(400), approve: z.literal(true),
});

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid procurement intelligence request.");
  return result.data;
}

function scope(req: Request) {
  return { businessId: getBusinessId(req), locationId: getLocationId(req), actorUserId: req.user!.id };
}

function access(req: Request) {
  return { ledger: callerHasPermission(req, "suppliers.view_ledger"), issues: callerHasPermission(req, "suppliers.view_issues") };
}

function handler(run: (req: Request) => Promise<unknown>, status = 200) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    try {
      res.status(status).json({ success: true, data: await run(req) });
    } catch (error) {
      sendSafeError(res, error, "Unable to complete the procurement intelligence request.");
    }
  };
}

router.get(`${root}/dashboard`, ...read, reportLimit, handler((req) => supplierIntelligenceDashboard(scope(req), parse(dateFilter, req.query), access(req))));
router.get(`${root}/negotiation/:supplierId`, ...read, reportLimit, handler((req) => {
  const { percent, ...filter } = parse(dateFilter.extend({ percent: z.coerce.number().min(0).max(100).default(2) }), req.query);
  return supplierNegotiationReport({ ...scope(req), supplierId: parse(pathId, req.params.supplierId) }, filter, access(req), percent);
}));
router.post(`${root}/opportunities`, ...read, reportLimit, handler((req) => compareSavingsOpportunities(scope(req), parse(opportunityInput, req.body))));
router.post(`${root}/opportunities/notify`, ...write, reportLimit, handler((req) => {
  const input = parse(z.strictObject({ basket: opportunityInput, threshold: z.number().min(0.01).max(99_999_999.99) }), req.body);
  return notifySavingsOpportunity(scope(req), input.basket, input.threshold);
}));
router.get(`${root}/savings`, ...read, reportLimit, handler((req) => readSavingsReport(scope(req), { ...parse(reportFilter, req.query), limit: 25 })));
router.get(`${root}/savings/options/:purchaseId`, ...read, requirePermission("purchases.edit"), reportLimit,
  handler((req) => savingsBaselineOptions(scope(req), parse(pathId, req.params.purchaseId))));
router.post(`${root}/savings/approve`, ...write, reportLimit,
  handler((req) => approveSavingsBaseline(scope(req), parse(approveInput, req.body)), 201));

function csvCell(value: string | number | null) {
  return `"${String(value ?? "").replace(/^[\t\r\n ]*[=+\-@]|^[\t\r\n]/, (head) => "'"+head).replaceAll('"', '""')}"`;
}

router.get(`${root}/savings.csv`, ...read, reportLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const result = await readSavingsReport(scope(req), { ...parse(reportFilter, req.query), limit: 500 });
    const rows = result.rows.map((row) => [
      csvCell(row.evidence.variantName), csvCell(row.variantId), csvCell(row.evidence.sourceSupplierName), csvCell(row.evidence.targetSupplierName),
      csvCell(row.evidence.sourceOrder), csvCell(row.evidence.targetOrder), csvCell(row.currency), row.quantity, row.baseline, row.planned,
      row.approvedSavings, row.actual ?? "", row.realized ?? "", csvCell(row.status), csvCell(row.category),
      csvCell(new Date(row.approvedAt).toISOString()), csvCell(row.methodology),
    ].join(","));
    const header = "Product,Variant ID,Baseline supplier,Order supplier,Baseline order,Order,Currency,Base quantity,Baseline amount,Planned amount,Approved estimate,Actual cost,Realized variance,Status,Category,Approved at,Method";
    res.attachment(`procurement-savings-page-${result.page}.csv`).type("text/csv")
      .send([header, ...rows].join("\r\n"));
  } catch (error) {
    sendSafeError(res, error, "Unable to export procurement savings.");
  }
});

export default router;
