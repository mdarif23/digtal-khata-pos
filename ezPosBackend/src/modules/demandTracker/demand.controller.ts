import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import { UnauthorizedError } from "../../utils/handleError.js";
import * as demandService from "./demand.service.js";
import * as workflowService from "./demandWorkflow.service.js";
import {
  createDemandRequestSchema,
  demandListQuerySchema,
  demandStatusPatchSchema,
  demandSuggestQuerySchema,
} from "./demand.schemas.js";

function getActorUserId(req: Request): number {
  if (!req.user) {
    throw new UnauthorizedError("Authentication required.");
  }
  return req.user.id;
}

function validationError(res: Response, message: string, errors: unknown) {
  return res.status(400).json({ success: false, message, errors });
}

// ---------------------------------------------------------------------------
// POST /api/product-demands/requests — record a customer request
// ---------------------------------------------------------------------------
export async function createDemandRequest(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const locationId = getLocationId(req);
    const actorUserId = getActorUserId(req);
    const parsed = createDemandRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid demand request", parsed.error.flatten());
    }
    const data = await demandService.createDemandRequest(
      businessId,
      locationId,
      parsed.data,
      actorUserId,
    );
    res.status(201).json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to record the customer request.");
  }
}

// ---------------------------------------------------------------------------
// GET /api/product-demands — tracker list (server-side pagination)
// ---------------------------------------------------------------------------
export async function listDemands(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const parsed = demandListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return validationError(res, "Invalid demand filters", parsed.error.flatten());
    }
    const { rows, total } = await demandService.listDemands(businessId, parsed.data);
    res.json({
      success: true,
      data: rows,
      meta: {
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / parsed.data.pageSize)),
      },
    });
  } catch (error) {
    sendSafeError(res, error, "Unable to load demands.");
  }
}

// ---------------------------------------------------------------------------
// GET /api/product-demands/suggest — previously requested names (POS dialog)
// ---------------------------------------------------------------------------
export async function suggestDemandNames(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const parsed = demandSuggestQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return validationError(res, "Invalid suggestion query", parsed.error.flatten());
    }
    const suggestions = await demandService.suggestDemandNames(
      businessId,
      parsed.data.q,
      parsed.data.limit,
    );
    res.json({ success: true, data: suggestions });
  } catch (error) {
    sendSafeError(res, error, "Unable to load suggestions.");
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/product-demands/:id/status — validated workflow transition
// ---------------------------------------------------------------------------
export async function patchDemandStatus(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const demandId = Number(req.params.id);
    const parsed = demandStatusPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid status change", parsed.error.flatten());
    }
    await workflowService.transitionDemandStatus(
      businessId,
      demandId,
      parsed.data.status,
      actorUserId,
      parsed.data.reason ?? null,
    );
    res.json({ success: true, data: { id: demandId, status: parsed.data.status } });
  } catch (error) {
    sendSafeError(res, error, "Unable to update the demand status.");
  }
}
