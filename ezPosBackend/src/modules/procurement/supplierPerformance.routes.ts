import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { captureSupplierScore, getSupplierPerformance, readScoreSettings, saveScoreSettings } from "./supplierScorecard.service.js";

const router = Router();
const read = [requireAuth, requireBusinessContext(), requireLocationAccess(), requirePermission("purchases.view")] as const;
const manage = [...read, requireFullAccess, requirePermission("suppliers.manage_scorecards")] as const;
const path = "/api/procurement/suppliers/:supplierId/performance";
const settingsPath = "/api/procurement/supplier-score-settings";
const period = z.strictObject({ from: z.iso.date().optional(), to: z.iso.date().optional() });
const id = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive().max(2147483647));
const weight = z.number().int().min(0).max(100);
const settings = z.strictObject({
  expectedRevision: z.number().int().min(0).max(2147483646),
  weights: z.strictObject({ pricing: weight, delivery: weight, quality: weight, fulfillment: weight, commercial: weight })
    .refine((values) => Object.values(values).reduce((sum, value) => sum + value, 0) === 100, "Scorecard weights must total 100%."),
  lateToleranceDays: z.number().int().min(0).max(14),
  targetPaymentDays: z.number().int().min(1).max(365),
  targetAdvancePercent: z.number().int().min(0).max(100),
});

function parse<T>(schema: z.ZodType<T>, raw: unknown) {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid supplier performance request.");
  return result.data;
}

function scope(req: Request) {
  return { businessId: getBusinessId(req), locationId: getLocationId(req),
    supplierId: parse(id, req.params.supplierId), actorUserId: req.user!.id };
}

function reply(res: Response, data: unknown, status = 200) {
  return res.status(status).set("Cache-Control", "private, no-store").json({ success: true, data });
}

router.get(path, ...read, async (req, res) => {
  try {
    return reply(res, await getSupplierPerformance(scope(req), parse(period, req.query)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load supplier performance.");
  }
});

router.post(`${path}/snapshots`, ...manage, async (req, res) => {
  try {
    const data = await captureSupplierScore(scope(req), parse(period, req.body));
    return reply(res, data, data.replayed ? 200 : 201);
  } catch (error) {
    return sendSafeError(res, error, "Unable to save scorecard snapshot.");
  }
});

router.get(settingsPath, ...read, async (req, res) => {
  try {
    return reply(res, await readScoreSettings(db, getBusinessId(req)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load scorecard settings.");
  }
});

router.put(settingsPath, ...manage, async (req, res) => {
  try {
    return reply(res, await saveScoreSettings(getBusinessId(req), getLocationId(req), req.user!.id, parse(settings, req.body)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to save scorecard settings.");
  }
});

export default router;
