import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId, getOptionalLocationId } from "../../middleware/location.js";
import { resolveOptionalLocationParam as resolveLocationFilter } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import { UnauthorizedError } from "../../utils/handleError.js";
import * as demandService from "./demand.service.js";
import * as workflowService from "./demandWorkflow.service.js";
import * as bridgeService from "./demandPurchaseBridge.js";
import * as notificationService from "./demandNotifications.js";
import * as analyticsService from "./demandAnalytics.service.js";
import {
  createDemandRequestSchema,
  demandCreateProductSchema,
  demandCreatePurchaseOrderSchema,
  demandLinkProductSchema,
  demandListQuerySchema,
  demandMergeSchema,
  demandAnalyticsQuerySchema,
  demandNotifySchema,
  demandRequestPatchSchema,
  demandSettingsPatchSchema,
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

// ---------------------------------------------------------------------------
// GET /api/product-demands/dashboard — stat cards for the tracker page
// ---------------------------------------------------------------------------
export async function getDemandDashboard(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const stats = await demandService.getDashboardStats(businessId);
    res.json({ success: true, data: stats });
  } catch (error) {
    sendSafeError(res, error, "Unable to load demand statistics.");
  }
}

// ---------------------------------------------------------------------------
// GET /api/product-demands/:id — detail: requests, history, live stock
// ---------------------------------------------------------------------------
export async function getDemandDetail(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const demandId = Number(req.params.id);
    const detail = await demandService.getDemandDetail(businessId, demandId);
    res.json({ success: true, data: detail });
  } catch (error) {
    sendSafeError(res, error, "Unable to load the demand detail.");
  }
}

// ---------------------------------------------------------------------------
// POST /api/product-demands/:id/merge — fold a duplicate into a survivor
// ---------------------------------------------------------------------------
export async function mergeDemand(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const sourceId = Number(req.params.id);
    const parsed = demandMergeSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid merge request", parsed.error.flatten());
    }
    const data = await workflowService.mergeDemands(
      businessId,
      sourceId,
      parsed.data.targetDemandId,
      actorUserId,
      parsed.data.reason ?? null,
    );
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to merge the demands.");
  }
}

// ---------------------------------------------------------------------------
// GET /api/product-demands/settings — thresholds & notification prefs
// ---------------------------------------------------------------------------
export async function getDemandSettings(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const settings = await demandService.getOrCreateSettings(businessId);
    res.json({ success: true, data: settings });
  } catch (error) {
    sendSafeError(res, error, "Unable to load demand settings.");
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/product-demands/settings — configurable thresholds (admin)
// ---------------------------------------------------------------------------
export async function patchDemandSettings(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const parsed = demandSettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid demand settings", parsed.error.flatten());
    }
    const settings = await demandService.updateDemandSettings(
      businessId,
      parsed.data,
      actorUserId,
    );
    res.json({ success: true, data: settings });
  } catch (error) {
    sendSafeError(res, error, "Unable to save demand settings.");
  }
}

// ---------------------------------------------------------------------------
// POST /api/product-demands/:id/link-product — link an existing product
// ---------------------------------------------------------------------------
export async function linkDemandProduct(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const demandId = Number(req.params.id);
    const parsed = demandLinkProductSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid product link", parsed.error.flatten());
    }
    const data = await bridgeService.linkProductToDemand(
      businessId,
      demandId,
      parsed.data.productId,
      parsed.data.variantId,
      actorUserId,
    );
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to link the product.");
  }
}

// ---------------------------------------------------------------------------
// POST /api/product-demands/:id/create-product — guided quick creation
// ---------------------------------------------------------------------------
export async function createDemandProduct(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const demandId = Number(req.params.id);
    const parsed = demandCreateProductSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid product creation", parsed.error.flatten());
    }
    const data = await bridgeService.createProductFromDemand(
      businessId,
      demandId,
      {
        unitId: parsed.data.unitId,
        sellingPrice: parsed.data.sellingPrice,
        name: parsed.data.name,
        categoryId: parsed.data.categoryId ?? undefined,
        brandId: parsed.data.brandId ?? undefined,
        locationId: getOptionalLocationId(req),
      },
      actorUserId,
    );
    res.status(201).json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to create the product.");
  }
}

// ---------------------------------------------------------------------------
// POST /api/product-demands/:id/create-purchase-order — atomic claim + PO
// ---------------------------------------------------------------------------
export async function createDemandPurchaseOrder(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const demandId = Number(req.params.id);
    const parsed = demandCreatePurchaseOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid purchase order", parsed.error.flatten());
    }
    const data = await bridgeService.createPurchaseOrderFromDemand(
      businessId,
      demandId,
      {
        variantId: parsed.data.variantId,
        supplierId: parsed.data.supplierId ?? null,
        quantity: parsed.data.quantity,
        purchasePrice: parsed.data.purchasePrice,
        notes: parsed.data.notes,
      },
      actorUserId,
    );
    res.status(201).json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to create the purchase order.");
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/product-demands/:id/requests/:requestId — interest + contact
// ---------------------------------------------------------------------------
export async function patchDemandRequest(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const demandId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const parsed = demandRequestPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid request update", parsed.error.flatten());
    }
    await workflowService.updateRequestInterest(
      businessId,
      demandId,
      requestId,
      parsed.data,
      actorUserId,
    );
    res.json({
      success: true,
      data: { id: requestId, interestStatus: parsed.data.interestStatus },
    });
  } catch (error) {
    sendSafeError(res, error, "Unable to update the request.");
  }
}

// ---------------------------------------------------------------------------
// POST /api/product-demands/:id/notify-customers — "product arrived" comms
// ---------------------------------------------------------------------------
export async function notifyDemandCustomers(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const actorUserId = getActorUserId(req);
    const demandId = Number(req.params.id);
    const parsed = demandNotifySchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(res, "Invalid notification request", parsed.error.flatten());
    }
    const data = await notificationService.notifyDemandCustomers(
      businessId,
      demandId,
      parsed.data.channel,
      actorUserId,
    );
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to notify the customers.");
  }
}

// ---------------------------------------------------------------------------
// GET /api/product-demands/analytics — volume + funnel + actual profitability
// ---------------------------------------------------------------------------
export async function getDemandAnalytics(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const parsed = demandAnalyticsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return validationError(res, "Invalid analytics filters", parsed.error.flatten());
    }
    // ?locationId= validated against the caller's accessible locations
    // (reports convention); absent/'all' = business-wide.
    const locationId = await resolveLocationFilter(req);
    const data = await analyticsService.getDemandAnalytics(businessId, {
      dateFrom: parsed.data.dateFrom,
      dateTo: parsed.data.dateTo,
      locationId,
      granularity: parsed.data.granularity,
    });
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load demand analytics.");
  }
}
