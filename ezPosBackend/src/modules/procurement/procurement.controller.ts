import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as priceAlertsService from "./priceAlerts.service.js";
import * as priceCheckService from "./priceCheck.service.js";
import * as priceHistoryService from "./priceHistory.service.js";
import * as reorderPlanningService from "./reorderPlanning.service.js";
import * as supplierMonitoringService from "./supplierMonitoring.service.js";
import { compareSupplierBaskets, supplierComparisonInput } from "./supplierComparison.service.js";
import {
  alertSettingsSchema,
  createObservationSchema,
  listObservationsQuerySchema,
  observationIdParamSchema,
  supplierHistoryQuerySchema,
  supplierIdParamSchema,
  supplierVariantTrendQuerySchema,
  updateObservationSchema,
  updateOrderSettingsSchema,
} from "./schemas/priceCheck.schema.js";
import {
  priceHistoryQuerySchema,
  priceOverviewQuerySchema,
  variantIdParamSchema,
} from "./schemas/priceHistory.schema.js";
import {
  reorderDashboardQuerySchema,
} from "./schemas/reorderPlanning.schema.js";

export async function compareSuppliers(req: Request, res: Response) {
  try {
    const parsed = supplierComparisonInput.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Invalid supplier comparison." });
    }
    const data = await compareSupplierBaskets({ businessId: getBusinessId(req), locationId: getLocationId(req) }, parsed.data);
    return res.set("Cache-Control", "private, no-store").json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to compare suppliers.");
  }
}

export async function getPriceOverview(req: Request, res: Response) {
  try {
    const parsed = priceOverviewQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid query parameters",
        errors: parsed.error.flatten(),
      });
    }
    const result = await priceHistoryService.getPriceOverview(
      getBusinessId(req),
      { ...parsed.data, locationId: getLocationId(req) },
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load the price overview.");
  }
}

export async function getVariantPriceHistory(req: Request, res: Response) {
  try {
    const parsedParams = variantIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid variant id",
        errors: parsedParams.error.flatten(),
      });
    }
    const parsedQuery = priceHistoryQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({
        message: "Invalid query parameters",
        errors: parsedQuery.error.flatten(),
      });
    }
    const result = await priceHistoryService.getVariantPriceHistory(
      getBusinessId(req),
      parsedParams.data.variantId,
      { ...parsedQuery.data, locationId: getLocationId(req) },
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load the price history.");
  }
}

export async function createObservation(req: Request, res: Response) {
  try {
    const parsed = createObservationSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid price check data",
        errors: parsed.error.flatten(),
      });
    }
    if (!req.user) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const result = await priceCheckService.createObservation(
      getBusinessId(req),
      req.user.id,
      parsed.data,
    );
    return res.status(201).json({
      success: true,
      message: "Price observation recorded",
      data: result,
    });
  } catch (err) {
    return sendSafeError(res, err, "Failed to record the price observation.");
  }
}

export async function listObservations(req: Request, res: Response) {
  try {
    const parsed = listObservationsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid query parameters",
        errors: parsed.error.flatten(),
      });
    }
    const result = await priceCheckService.listObservations(
      getBusinessId(req),
      parsed.data,
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load price check history.");
  }
}

export async function updateObservation(req: Request, res: Response) {
  try {
    const parsedParams = observationIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid observation id",
        errors: parsedParams.error.flatten(),
      });
    }
    const parsed = updateObservationSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid price check data",
        errors: parsed.error.flatten(),
      });
    }
    if (!req.user) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const result = await priceCheckService.updateObservation(
      getBusinessId(req),
      req.user.id,
      parsedParams.data.id,
      parsed.data,
    );
    return res.status(200).json({
      success: true,
      message: "Price observation updated",
      data: result,
    });
  } catch (err) {
    return sendSafeError(res, err, "Failed to update the price observation.");
  }
}

export async function deleteObservation(req: Request, res: Response) {
  try {
    const parsedParams = observationIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid observation id",
        errors: parsedParams.error.flatten(),
      });
    }
    if (!req.user) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    await priceCheckService.deleteObservation(
      getBusinessId(req),
      req.user.id,
      parsedParams.data.id,
    );
    return res.status(200).json({
      success: true,
      message: "Price observation deleted",
    });
  } catch (err) {
    return sendSafeError(res, err, "Failed to delete the price observation.");
  }
}

// ---- Phase 3: supplier monitoring + alert settings ----

export async function getSupplierDetail(req: Request, res: Response) {
  try {
    const parsedParams = supplierIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid supplier id",
        errors: parsedParams.error.flatten(),
      });
    }
    const result = await supplierMonitoringService.getSupplierDetail(
      getBusinessId(req),
      parsedParams.data.supplierId,
      getLocationId(req),
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load the supplier.");
  }
}

export async function getSupplierPriceHistory(req: Request, res: Response) {
  try {
    const parsedParams = supplierIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid supplier id",
        errors: parsedParams.error.flatten(),
      });
    }
    const parsedQuery = supplierHistoryQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({
        message: "Invalid query parameters",
        errors: parsedQuery.error.flatten(),
      });
    }
    const result = await supplierMonitoringService.getSupplierPriceHistory(
      getBusinessId(req),
      parsedParams.data.supplierId,
      { ...parsedQuery.data, locationId: getLocationId(req) },
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Failed to load the supplier price history.",
    );
  }
}

export async function getSupplierVariantTrend(req: Request, res: Response) {
  try {
    const parsedParams = supplierIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid supplier id",
        errors: parsedParams.error.flatten(),
      });
    }
    const parsedQuery = supplierVariantTrendQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({
        message: "Invalid variant id",
        errors: parsedQuery.error.flatten(),
      });
    }
    const result = await supplierMonitoringService.getSupplierVariantTrend(
      getBusinessId(req),
      parsedParams.data.supplierId,
      parsedQuery.data.variantId,
      getLocationId(req),
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load the price trend.");
  }
}

export async function getAlertSettings(_req: Request, res: Response) {
  try {
    const result = await priceAlertsService.getAlertSettings(getBusinessId(_req));
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load alert settings.");
  }
}

export async function updateAlertSettings(req: Request, res: Response) {
  try {
    const parsed = alertSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid alert settings",
        errors: parsed.error.flatten(),
      });
    }
    const result = await priceAlertsService.updateAlertSettings(
      getBusinessId(req),
      parsed.data,
    );
    return res.status(200).json({
      success: true,
      message: "Alert settings saved",
      data: result,
    });
  } catch (err) {
    return sendSafeError(res, err, "Failed to save alert settings.");
  }
}

export async function getReorderDashboard(req: Request, res: Response) {
  try {
    const parsed = reorderDashboardQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid query parameters",
        errors: parsed.error.flatten(),
      });
    }
    const result = await reorderPlanningService.getReorderDashboard(
      getBusinessId(req),
      getLocationId(req),
      parsed.data,
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Failed to load the reorder dashboard.");
  }
}

export async function updateSupplierOrderSettings(req: Request, res: Response) {
  try {
    const parsedParams = supplierIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({
        message: "Invalid supplier id",
        errors: parsedParams.error.flatten(),
      });
    }
    const parsed = updateOrderSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid order settings",
        errors: parsed.error.flatten(),
      });
    }
    const result = await supplierMonitoringService.updateSupplierOrderSettings(
      getBusinessId(req),
      parsedParams.data.supplierId,
      parsed.data,
      getLocationId(req),
    );
    return res.status(200).json({
      success: true,
      message: "Order settings saved",
      data: result,
    });
  } catch (err) {
    return sendSafeError(res, err, "Failed to save the order settings.");
  }
}
