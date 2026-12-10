import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { commsSendRateLimit, purchaseEmailRateLimit, purchasePdfRateLimit } from "../../middleware/rateLimit.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as service from "./supplierQuotation.service.js";
import * as communication from "./supplierQuotation.communication.js";
import { approveInput, communicationInput, decisionInput, pathId, requestInput, revisionInput, versionInput } from "./supplierQuotation.schema.js";

const router = Router();
const read = [requireAuth, requireBusinessContext(), requireLocationAccess(), requirePermission("purchases.view")] as const;
const write = [...read, requireFullAccess] as const;
const create = [...write, requirePermission("purchases.create")] as const;
const edit = [...write, requirePermission("purchases.edit")] as const;
const contact = [...write, requirePermission("purchases.communicate"), commsSendRateLimit] as const;
const requests = "/api/procurement/quotation-requests";
const quotes = "/api/procurement/supplier-quotations/:quotationId";

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid supplier quotation request.");
  return result.data;
}

function scope(req: Request): service.Scope {
  return { businessId: getBusinessId(req), locationId: getLocationId(req), actorUserId: req.user!.id };
}

function handler(run: (req: Request) => Promise<unknown>, status = 200) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    try {
      res.status(status).json({ success: true, data: await run(req) });
    } catch (error) {
      sendSafeError(res, error, "Unable to complete the supplier quotation request.");
    }
  };
}

const quoteId = (req: Request) => parse(pathId, req.params.quotationId);
const before = (req: Request) => parse(pathId.optional(), req.query.before);

router.get(`${requests}/suppliers`, ...read, handler((req) => service.listRfqSuppliers(
  scope(req), parse(z.string().trim().min(1).max(100), req.query.search))));
router.get(requests, ...read, handler(async (req) => service.listRfq(scope(req), before(req))));
router.post(requests, ...create, handler((req) => service.createRfq(scope(req), parse(requestInput, req.body)), 201));
router.get(`${requests}/:requestId`, ...read, handler((req) => service.getRfq(scope(req), parse(pathId, req.params.requestId))));
router.get(`${quotes}/history`, ...read, handler((req) => service.listQuotationHistory(scope(req), quoteId(req), before(req))));
router.post(`${quotes}/revisions`, ...edit, handler((req) => service.saveRevision(scope(req), quoteId(req), parse(revisionInput, req.body)), 201));
router.post(`${quotes}/decision`, ...edit, handler((req) => service.decideQuotation(scope(req), quoteId(req), parse(decisionInput, req.body))));
router.post(`${quotes}/purchase-draft`, ...create, handler((req) => service.prepareQuotationDraft(
  scope(req), quoteId(req), parse(versionInput, req.body).version)));
router.post(`${quotes}/purchase-draft/approve`, ...edit, requirePermission("purchases.create"),
  handler((req) => service.approveQuotationDraft(scope(req), quoteId(req), parse(approveInput, req.body).version)));
router.post(`${quotes}/communications`, ...contact, purchaseEmailRateLimit, handler((req) => {
  const input = parse(communicationInput, req.body);
  return communication.contactSupplier(scope(req), quoteId(req), input.channel, input.resend);
}, 201));
router.post(`${quotes}/communications/:messageId/confirm`, ...contact,
  handler((req) => communication.confirmWhatsApp(scope(req), quoteId(req), parse(pathId, req.params.messageId))));
router.get(`${quotes}/request.pdf`, ...read, purchasePdfRateLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { pdf, filename } = await communication.getRfqPdf(scope(req), quoteId(req));
    res.attachment(filename).send(pdf);
  } catch (error) {
    sendSafeError(res, error, "Unable to render the quotation request.");
  }
});

export default router;
