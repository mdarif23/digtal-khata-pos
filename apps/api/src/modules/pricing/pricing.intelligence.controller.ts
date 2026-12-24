import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import { BadRequestError } from "../../utils/handleError.js";
import { getPricingProfitability, profitabilityQuerySchema } from "./pricing.profitability.js";
import { getPricingRecommendations } from "./pricing.recommendations.js";
import { priceScenarioSchema, simulatePriceChange } from "./pricing.scenario.js";

export async function getProfitability(req: Request, res: Response) {
  try {
    const parsed = profitabilityQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid profitability filters.");
    const data = await getPricingProfitability(getBusinessId(req), getLocationId(req), parsed.data,
      callerHasPermission(req, "pricing.history.view"));
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Could not load pricing profitability.");
  }
}

export async function getRecommendations(req: Request, res: Response) {
  try {
    const target = z.coerce.number().min(0).max(99.99).optional().safeParse(req.query.targetMargin);
    if (!target.success) throw new BadRequestError("Target margin must be below 100%.");
    const data = await getPricingRecommendations(getBusinessId(req), getLocationId(req), target.data,
      { forecasts: callerHasPermission(req, "reports.inventory.view"), purchasing: callerHasPermission(req, "purchases.view") });
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Could not load pricing recommendations.");
  }
}

export function postSimulation(req: Request, res: Response) {
  try {
    const parsed = priceScenarioSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BadRequestError(issue ? `Invalid ${String(issue.path[0] ?? "scenario")}: ${issue.message}` : "Invalid scenario.");
    }
    return res.json({ success: true, data: simulatePriceChange(parsed.data) });
  } catch (error) {
    return sendSafeError(res, error, "Could not calculate this scenario.");
  }
}
