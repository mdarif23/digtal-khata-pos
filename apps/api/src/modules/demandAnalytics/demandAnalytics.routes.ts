import { Router, type Request } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { demandWindows, forecastHorizons } from "./demandAnalytics.calculations.js";
import type { DemandWindow, ForecastHorizon } from "./demandAnalytics.calculations.js";
import { loadDemandForecast } from "./demandAnalytics.service.js";
import { loadReplenishment } from "../replenishment/replenishment.service.js";
import type { SafetyStockPolicy } from "../replenishment/replenishment.calculations.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { loadStockBalance } from "../replenishment/stockBalancing.service.js";
import { adjustmentSchema, balanceSchema } from "./forecastPlanning.schema.js";
import { loadForecastPlanning, removeForecastAdjustment, saveForecastAdjustment } from "./forecastPlanning.service.js";
import { forecastJobSettingsSchema } from "./forecastJobs.rules.js";
import { getForecastJobMonitor, runForecastJob } from "./forecastJobs.service.js";
import { readJobLocations, writeJobSettings } from "./forecastJobs.store.js";
import { loadForecastSummary } from "./forecastSummary.service.js";

const router = Router();
const integerId = z.number().int().positive().max(2_147_483_647);
const variantIdSchema = z.coerce.number().pipe(integerId);
const querySchema = z.object({
  window: z.enum(demandWindows.map(String)).default("30").transform((value) => Number(value) as DemandWindow),
  horizon: z.enum(forecastHorizons.map(String)).default("7").transform((value) => Number(value) as ForecastHorizon),
});
const summaryInput = z.object({
  variantIds: z.array(integerId).min(1).max(25).refine((ids) => ids.length === new Set(ids).size),
}).strict();
const forecastReadLimit = rateLimit({
  windowMs: 60_000, limit: 90, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `${getBusinessId(req)}:${req.user!.id}`,
  message: { success: false, message: "Too many forecast requests. Try again in a minute." },
});
const queryId = z.string().regex(/^\d+$/).transform(Number).pipe(integerId);
const quantity = z.string().regex(/^\d+(?:\.\d{1,3})?$/).transform(Number).pipe(z.number().min(0).max(999_999_999.999));
const days = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(90));
const projectionQuery = querySchema.extend({
  horizon: z.enum(forecastHorizons.map(String)).default("30").transform((value) => Number(value) as ForecastHorizon),
  reviewDays: days.optional(),
  supplierId: queryId.optional(),
  packConversionId: queryId.optional(),
  safetyUnits: quantity.optional(),
  bufferDays: days.optional(),
  serviceLevel: z.enum(["90", "95", "97", "99"]).optional(),
  minimumOrderQuantity: quantity.optional(),
  maximumOrderQuantity: quantity.optional(),
}).refine(({ safetyUnits, bufferDays, serviceLevel, reviewDays, minimumOrderQuantity, maximumOrderQuantity }) =>
  [safetyUnits, bufferDays, serviceLevel].filter((value) => value !== undefined).length <= 1 &&
  reviewDays !== 0 && (maximumOrderQuantity === undefined || maximumOrderQuantity >= (minimumOrderQuantity ?? 0)));

router.get(
  "/api/inventory-intelligence/variants/:variantId/demand",
  requireAuth,
  requireBusinessContext(),
  requirePermission("reports.inventory.view"),
  requireLocationAccess(),
  forecastReadLimit,
  async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const id = variantIdSchema.safeParse(req.params.variantId);
      const query = querySchema.safeParse(req.query);
      if (!id.success || !query.success) throw new BadRequestError("Invalid variant, demand window, or forecast horizon.");
      const { window, horizon } = query.data;
      const data = await loadDemandForecast(getBusinessId(req), getLocationId(req), id.data, window, horizon);
      if (!data) throw new NotFoundError("Variant not found.");
      res.json({ success: true, data });
    } catch (error) {
      sendSafeError(res, error, "Unable to load demand analytics.");
    }
  },
);

router.get(
  "/api/inventory-intelligence/variants/:variantId/replenishment",
  requireAuth,
  requireBusinessContext(),
  requirePermission("reports.inventory.view"),
  requirePermission("purchases.view"),
  requireLocationAccess(),
  forecastReadLimit,
  async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const id = variantIdSchema.safeParse(req.params.variantId);
      const parsed = projectionQuery.safeParse(req.query);
      if (!id.success || !parsed.success) throw new BadRequestError("Invalid replenishment parameters.");
      const { safetyUnits, bufferDays, serviceLevel, ...options } = parsed.data;
      let safetyStock: SafetyStockPolicy = { method: "unconfigured" };
      if (safetyUnits !== undefined) safetyStock = { method: "fixed", units: safetyUnits };
      else if (bufferDays !== undefined) safetyStock = { method: "buffer_days", days: bufferDays };
      else if (serviceLevel !== undefined) safetyStock = { method: "statistical", serviceLevel: Number(serviceLevel) as 90 | 95 | 97 | 99 };
      const data = await loadReplenishment(getBusinessId(req), getLocationId(req), id.data, {
        ...options, safetyStock, reviewDays: options.reviewDays ?? 14,
        useLaunchReviewDays: options.reviewDays === undefined,
        minimumOrderQuantity: options.minimumOrderQuantity ?? 0,
        maximumOrderQuantity: options.maximumOrderQuantity ?? null,
      });
      res.json({ success: true, data });
    } catch (error) {
      sendSafeError(res, error, "Unable to load the replenishment projection.");
    }
  },
);

const planningPath = "/api/inventory-intelligence/variants/:variantId";
const advancedRead = [requireAuth, requireBusinessContext(), requirePermission("reports.inventory.view"), requireLocationAccess()] as const;
const adjustmentWrite = [...advancedRead, requireFullAccess, requirePermission("inventory.forecasting.override")] as const;
const planningLimit = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => String(req.user!.id),
  message: { success: false, message: "Too many inventory planning requests. Try again in a minute." },
});

router.post("/api/inventory-intelligence/forecast-summary", ...advancedRead, forecastReadLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const body = summaryInput.safeParse(req.body);
    const query = querySchema.safeParse(req.query);
    if (!body.success || !query.success) throw new BadRequestError("Select up to 25 distinct variants and a valid forecast period.");
    const data = await loadForecastSummary(getBusinessId(req), getLocationId(req), body.data.variantIds,
      query.data.window, query.data.horizon, callerHasPermission(req, "purchases.view"));
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load the forecast summary.");
  }
});

const jobsPath = "/api/inventory-intelligence/forecast-jobs";
router.get(jobsPath, ...advancedRead, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const scope = (await readJobLocations(getBusinessId(req), getLocationId(req)))[0];
    if (!scope) throw new NotFoundError("Forecast location not available.");
    res.json({ success: true, data: await getForecastJobMonitor(scope, callerHasPermission(req, "purchases.view")) });
  } catch (error) {
    sendSafeError(res, error, "Unable to load forecast jobs.");
  }
});

router.put(`${jobsPath}/settings`, ...advancedRead, requireFullAccess, requirePermission("settings.edit"), planningLimit, async (req, res) => {
  try {
    const input = forecastJobSettingsSchema.safeParse(req.body);
    if (!input.success) throw new BadRequestError("Invalid forecast alert settings.");
    res.json({ success: true, data: await writeJobSettings(getBusinessId(req), req.user!.id, input.data) });
  } catch (error) {
    sendSafeError(res, error, "Unable to save forecast settings.");
  }
});

router.post(`${jobsPath}/refresh`, ...advancedRead, requireFullAccess, requirePermission("settings.edit"), planningLimit, async (req, res) => {
  try {
    const result = await runForecastJob(getBusinessId(req), getLocationId(req), req.user!.id);
    res.status(result === "failed" ? 500 : result === "busy" || result === "not_due" ? 409 : 200)
      .json({ success: result === "completed", data: result,
        ...(result !== "completed" ? { message: result === "not_due" ? "A manual refresh ran recently. Try again in five minutes." :
          result === "busy" ? "A forecast refresh is already in progress or the worker is busy." : "Unable to refresh forecasts. Check the run history." } : {}) });
  } catch (error) {
    sendSafeError(res, error, "Unable to refresh forecasts.");
  }
});

function planningScope(req: Request) {
  const variant = variantIdSchema.safeParse(req.params["variantId"]);
  const query = querySchema.safeParse(req.query);
  if (!variant.success || !query.success) throw new BadRequestError("Invalid variant, demand window, or forecast horizon.");
  return { businessId: getBusinessId(req), locationId: getLocationId(req), variantId: variant.data, ...query.data };
}

function planningActor(req: Request) {
  return { userId: req.user!.id, role: req.membership!.roleName };
}

router.get(`${planningPath}/forecast-planning`, ...advancedRead, planningLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const data = await loadForecastPlanning(planningScope(req), callerHasPermission(req, "demand.view"));
    if (!data) throw new NotFoundError("Variant not found.");
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load advanced demand planning.");
  }
});

router.post(`${planningPath}/forecast-planning`, ...adjustmentWrite, planningLimit, async (req, res) => {
  try {
    const body = adjustmentSchema.safeParse(req.body);
    if (!body.success) throw new BadRequestError(body.error.issues[0]?.message ?? "Invalid forecast adjustment.");
    await saveForecastAdjustment(planningScope(req), planningActor(req), body.data);
    res.status(201).json({ success: true });
  } catch (error) {
    sendSafeError(res, error, "Unable to save the forecast adjustment.");
  }
});

router.delete(`${planningPath}/forecast-planning/:adjustmentId`, ...adjustmentWrite, planningLimit, async (req, res) => {
  try {
    const id = variantIdSchema.safeParse(req.params["adjustmentId"]);
    if (!id.success) throw new BadRequestError("Invalid forecast adjustment.");
    await removeForecastAdjustment(planningScope(req), planningActor(req), id.data);
    res.status(204).end();
  } catch (error) {
    sendSafeError(res, error, "Unable to remove the forecast adjustment.");
  }
});

router.post(`${planningPath}/stock-balance`, ...advancedRead, requirePermission("inventory.transfer"), planningLimit, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const options = balanceSchema.safeParse(req.body);
    if (!options.success) throw new BadRequestError(options.error.issues[0]?.message ?? "Invalid stock balancing parameters.");
    const { businessId, locationId, variantId, window, horizon } = planningScope(req);
    const allowed = await listAccessibleLocationIds(businessId, req.user!.id, req.membership!.permissions.includes("*"));
    const canViewCost = callerHasPermission(req, "products.view_cost");
    const purchaseActor = options.data.comparePurchase && callerHasPermission(req, "purchases.view") && canViewCost ? req.user!.id : null;
    const data = await loadStockBalance(businessId, locationId, variantId, window, horizon, allowed, options.data, purchaseActor, canViewCost);
    res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to assess stock balancing.");
  }
});

export default router;
