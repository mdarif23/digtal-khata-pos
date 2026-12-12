import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { getOptionalLocationId } from "../../middleware/location.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { recordAuditInTx } from "../../services/audit.js";
import { db } from "../../db/schema/index.js";
import { healthVariant, loadInventoryHealth, resolveHealthLocations, restrictHealthLocations, summarizeHealth } from "./inventoryHealth.service.js";
import { changeHealthSettings, getHealthSettings } from "./inventoryHealth.settings.js";
import { readHealthBatches, readHealthVariantPeers } from "./inventoryHealth.query.js";
import { checkStockSort, stockExport, stockPage } from "./inventoryHealth.worklist.js";
import { inventoryInsights } from "./inventoryHealth.insights.js";
import { changeAction, getActionDetail, listActions } from "./inventoryHealth.actions.js";
import { actionQuery, changeActionSchema, clearanceInput, historyQuery, recommendationKey } from "./inventoryHealth.actionValidation.js";
import { simulateClearance } from "./inventoryHealth.clearance.js";
import { purchaseWarnings, stockBalance, warningInput } from "./inventoryHealth.operations.js";
import { healthId, healthScopeQuery, insightQuery, settingsPatch, stockFilters, stockListQuery } from "./inventoryHealth.validation.js";

import { alertSettingsSchema } from "./inventoryHealth.monitorRules.js";
import { listInventoryAlerts, readAlertSettings, readInventoryTrends, writeAlertSettings } from "./inventoryHealth.monitor.js";

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid request.");
  return parsed.data;
}

async function readHealth(req: Request) {
  const { locationId } = validate(healthScopeQuery, req.query);
  const locations = await resolveHealthLocations(req, locationId);
  return loadInventoryHealth(getBusinessId(req), locations);
}

export async function getAlertSettings(req: Request, res: Response) {
  try {
    res.json({ success: true, data: await readAlertSettings(getBusinessId(req)) });
  } catch (err) {
    sendSafeError(res, err, "Unable to load alert settings.");
  }
}

export async function updateAlertSettings(req: Request, res: Response) {
  try {
    const settings = validate(alertSettingsSchema, req.body);
    const data = await writeAlertSettings(getBusinessId(req), req.user!.id, settings, callerHasPermission(req, "*"));
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to save alert settings.");
  }
}

export async function getInventoryAlerts(req: Request, res: Response) {
  try {
    const { locationId } = validate(healthScopeQuery, req.query);
    const allowed = await resolveHealthLocations(req, "all");
    const selected = restrictHealthLocations(allowed, locationId);
    const data = await listInventoryAlerts(getBusinessId(req), selected, {
      cost: callerHasPermission(req, "products.view_cost"),
      transfer: callerHasPermission(req, "inventory.transfer"),
      purchase: callerHasPermission(req, "purchases.view"),
    }, allowed);
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load Inventory Health alerts.");
  }
}

export async function getInventoryTrends(req: Request, res: Response) {
  try {
    const { locationId, days } = validate(healthScopeQuery.extend({
      days: z.enum(["30", "90", "180", "365"]).default("90").transform(Number),
    }), req.query);
    const locations = await resolveHealthLocations(req, locationId);
    const cost = callerHasPermission(req, "products.view_cost");
    const owner = callerHasPermission(req, "*");
    const businessWide = owner && (locationId === undefined || locationId === "all");
    const data = await readInventoryTrends(getBusinessId(req), locations, days, cost, businessWide,
      owner && callerHasPermission(req, "finance.profit.view"));
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load Inventory Health trends.");
  }
}

export async function getSummary(req: Request, res: Response) {
  try {
    const data = summarizeHealth(await readHealth(req), callerHasPermission(req, "products.view_cost"));
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load inventory health.");
  }
}

export async function getVariant(req: Request, res: Response) {
  try {
    const id = validate(healthId, req.params.variantId);
    const includeCost = callerHasPermission(req, "products.view_cost");
    const businessId = getBusinessId(req);
    const { locationId } = validate(healthScopeQuery, req.query);
    const locations = await resolveHealthLocations(req, locationId);
    const variants = await readHealthVariantPeers(businessId, id);
    const health = await loadInventoryHealth(businessId, locations, new Date(), undefined, variants);
    const detail = healthVariant(health, id, includeCost);
    const batches = await readHealthBatches(getBusinessId(req), id, detail.locations.map((location) => location.locationId), includeCost);
    res.json({ success: true, data: { ...detail, canViewCost: includeCost, batches } });
  } catch (err) {
    sendSafeError(res, err, "Unable to load variant inventory health.");
  }
}

export async function getStockWorklist(req: Request, res: Response) {
  try {
    const filters = validate(stockListQuery, req.query);
    const includeCost = callerHasPermission(req, "products.view_cost");
    checkStockSort(filters, includeCost);
    const locations = await resolveHealthLocations(req, filters.locationId);
    const health = await loadInventoryHealth(getBusinessId(req), locations, new Date(), filters.search);
    res.json({ success: true, data: stockPage(health, filters, includeCost, filters.page, filters.limit) });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the stock worklist.");
  }
}

export async function checkStockExport(req: Request, res: Response) {
  try {
    const filters = validate(stockFilters, req.query);
    checkStockSort(filters, callerHasPermission(req, "products.view_cost"));
    await resolveHealthLocations(req, filters.locationId);
    res.status(204).end();
  } catch (err) {
    sendSafeError(res, err, "Unable to verify inventory export access.");
  }
}

export async function exportStockWorklist(req: Request, res: Response) {
  try {
    const filters = validate(stockFilters, req.query);
    const includeCost = callerHasPermission(req, "products.view_cost");
    checkStockSort(filters, includeCost);
    const businessId = getBusinessId(req);
    const locations = await resolveHealthLocations(req, filters.locationId);
    const health = await loadInventoryHealth(businessId, locations, new Date(), filters.search);
    const { file, count } = stockExport(health, filters, includeCost);
    await recordAuditInTx(db, {
      businessId, actorUserId: req.user!.id, action: "data.exported", entityType: "inventory_health",
      metadata: { locationIds: locations, rowCount: count, includeCost },
    });
    res.set("Content-Type", file.contentType)
      .set("Content-Disposition", `attachment; filename="${file.filename}"`)
      .send(file.body);
  } catch (err) {
    sendSafeError(res, err, "Unable to export inventory health.");
  }
}

export async function getSettings(req: Request, res: Response) {
  try {
    res.json({ success: true, data: await getHealthSettings(getBusinessId(req)) });
  } catch (err) {
    sendSafeError(res, err, "Unable to load inventory health settings.");
  }
}

export async function getInsights(req: Request, res: Response) {
  try {
    const filters = validate(insightQuery, req.query);
    const locations = await resolveHealthLocations(req, filters.locationId);
    const data = await inventoryInsights(getBusinessId(req), locations, filters, {
      owner: callerHasPermission(req, "*"), cost: callerHasPermission(req, "products.view_cost"),
      sales: callerHasPermission(req, "reports.sales.view"), finance: callerHasPermission(req, "finance.profit.view"),
    });
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load inventory insights.");
  }
}

function actionAccess(req: Request) {
  return {
    cost: callerHasPermission(req, "products.view_cost"),
    purchase: callerHasPermission(req, "purchases.view"),
    return: callerHasPermission(req, "purchases.return") && req.subscriptionAccess?.accessMode === "full",
    manage: callerHasPermission(req, "inventory.health.recommendations.manage") &&
      req.subscriptionAccess?.accessMode === "full",
  };
}

export async function getStockBalance(req: Request, res: Response) {
  try {
    const { locationId, locationIds } = validate(healthScopeQuery.extend({
      locationIds: z.string().max(550).regex(/^\d+(?:,\d+){0,49}$/).transform((value) => value.split(","))
        .pipe(z.array(healthId)).optional(),
    }), req.query);
    const allowed = await resolveHealthLocations(req, undefined);
    const ids = locationIds ? locationIds.flatMap((id) => restrictHealthLocations(allowed, id)) : allowed;
    restrictHealthLocations(ids, locationId);
    res.json({ success: true, data: await stockBalance(getBusinessId(req), ids, locationId) });
  } catch (err) {
    sendSafeError(res, err, "Unable to load stock balancing suggestions.");
  }
}

export async function getPurchaseWarnings(req: Request, res: Response) {
  try {
    const input = validate(warningInput, req.body);
    const locationId = getOptionalLocationId(req);
    const data = locationId === null ? null :
      await purchaseWarnings(getBusinessId(req), locationId, input, callerHasPermission(req, "products.view_cost"));
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to check the purchase order against current stock.");
  }
}

export async function getRecommendations(req: Request, res: Response) {
  try {
    const filters = validate(actionQuery, req.query);
    const locations = await resolveHealthLocations(req, filters.locationId);
    const data = await listActions(getBusinessId(req), locations, filters, actionAccess(req));
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load inventory recommendations.");
  }
}

export async function getRecommendation(req: Request, res: Response) {
  try {
    const identity = validate(recommendationKey, req.params.key);
    const { before } = validate(historyQuery, req.query);
    await resolveHealthLocations(req, identity.locationId);
    const data = await getActionDetail(getBusinessId(req), identity, actionAccess(req), before);
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the inventory recommendation.");
  }
}

export async function updateRecommendation(req: Request, res: Response) {
  try {
    const identity = validate(recommendationKey, req.params.key);
    const input = validate(changeActionSchema, req.body);
    await resolveHealthLocations(req, identity.locationId);
    const data = await changeAction(getBusinessId(req), req.user!.id, identity, input, actionAccess(req));
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the inventory recommendation.");
  }
}

export async function priceClearance(req: Request, res: Response) {
  try {
    const input = validate(clearanceInput, req.body);
    await resolveHealthLocations(req, input.locationId);
    const data = await simulateClearance(getBusinessId(req), input);
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to calculate the clearance scenario.");
  }
}

export async function updateSettings(req: Request, res: Response) {
  try {
    const categoryId = req.params.categoryId === undefined ? undefined : validate(healthId, req.params.categoryId);
    const patch = req.method === "DELETE" ? null : validate(settingsPatch, req.body);
    const data = await changeHealthSettings(getBusinessId(req), req.user!.id, categoryId, patch);
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to save inventory health settings.");
  }
}
