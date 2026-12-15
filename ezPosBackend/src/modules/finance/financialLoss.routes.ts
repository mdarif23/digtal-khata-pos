import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getAssignedLocationScope, getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { sendSafeError } from "../../utils/safeError.js";
import { allocateSupplierAdvance, listSupplierAdvances, recordSupplierAdvance, reverseSupplierAdvance } from "./supplierAdvances.service.js";
import { listReceivableWriteOffs, recordReceivableWriteOff, reverseReceivableWriteOff } from "./receivableWriteOffs.service.js";

const router = Router();
const read = [requireAuth, requireBusinessContext(), requireLocationAccess()] as const;
const write = [...read, requireFullAccess] as const;
const positiveId = z.coerce.number().int().positive();
const money = z.number().positive().max(99_999_999).refine((value) => roundMoney(value) === value);
const approvalToken = z.string().regex(/^[0-9a-f]{48}$/).optional();
const reason = z.string().trim().min(3).max(500);
const entry = { requestId: z.uuid(), amount: money, approvalToken };
const correction = z.strictObject({ approvalToken, reason });
const advanceInput = z.strictObject({ ...entry, supplierId: positiveId, reason,
  method: z.enum(["cash", "bank_transfer", "cheque", "card", "other"]), externalReference: z.string().trim().min(1).max(120).optional() });
const allocationInput = z.strictObject({ ...entry, purchaseId: positiveId });
const writeOffInput = z.strictObject({ ...entry, reason });
const advanceBase = "/api/finance/supplier-advances";
const writeOffBase = "/api/due-management/sales/:saleId/write-offs";

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid financial control request.");
  return parsed.data;
}

async function scope(req: Request) {
  return { businessId: getBusinessId(req), actorId: req.user!.id,
    locationId: getLocationId(req), locationIds: await getAssignedLocationScope(req) };
}

type Scope = Awaited<ReturnType<typeof scope>>;
function handler(status: 200 | 201, operation: (req: Request, context: Scope) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      return res.status(status).json({ data: await operation(req, await scope(req)) });
    } catch (error) {
      return sendSafeError(res, error, "Unable to complete the financial control request.");
    }
  };
}

router.get(advanceBase, ...read, requirePermission("suppliers.view_ledger"), handler(200, (req, context) =>
  listSupplierAdvances(context, parse(positiveId.optional(), req.query.supplierId))));
router.post(advanceBase, ...write, requirePermission("suppliers.edit"), handler(201, (req, context) =>
  recordSupplierAdvance(context, parse(advanceInput, req.body))));
router.post(`${advanceBase}/:id/allocations`, ...write, requirePermission("suppliers.edit"), handler(201, (req, context) =>
  allocateSupplierAdvance(context, parse(positiveId, req.params.id), parse(allocationInput, req.body))));
router.post(`${advanceBase}/:id/reverse`, ...write, requirePermission("suppliers.approve_payment"), handler(200, (req, context) => {
  const input = parse(correction, req.body);
  return reverseSupplierAdvance(context, parse(positiveId, req.params.id), input.reason, input.approvalToken);
}));
router.post(`${advanceBase}/:id/allocations/:allocationId/reverse`, ...write, requirePermission("suppliers.approve_payment"), handler(200, (req, context) => {
  const input = parse(correction, req.body);
  return reverseSupplierAdvance(context, parse(positiveId, req.params.id), input.reason, input.approvalToken, parse(positiveId, req.params.allocationId));
}));
router.get(writeOffBase, ...read, requirePermission("customers.view_ledger"), handler(200, (req, context) =>
  listReceivableWriteOffs(context, parse(positiveId, req.params.saleId))));
router.post(writeOffBase, ...write, requirePermission("customers.write_off"), handler(201, (req, context) =>
  recordReceivableWriteOff(context, parse(positiveId, req.params.saleId), parse(writeOffInput, req.body))));
router.post(`${writeOffBase}/:id/reverse`, ...write, requirePermission("customers.write_off"), handler(200, (req, context) => {
  const input = parse(correction, req.body);
  return reverseReceivableWriteOff(context, parse(positiveId, req.params.saleId), parse(positiveId, req.params.id), input.reason, input.approvalToken);
}));
export default router;
