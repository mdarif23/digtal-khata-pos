import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import { decimalToMinor } from "../../utils/money.js";
import { cashRiskHorizons } from "./finance.cashRisk.calculations.js";
import { getCashRisk, saveCashRiskPolicy } from "./finance.cashRisk.service.js";

const amount = z.string().refine((value) => /^\d{1,12}(?:\.\d{1,2})?$/.test(value) && decimalToMinor(value) > 0n);
const alertSettings = {
  horizon: z.enum(cashRiskHorizons), alertsEnabled: z.boolean(), cooldownHours: z.number().int().min(1).max(168),
};
const policy = z.discriminatedUnion("reserveMethod", [
  z.strictObject({ ...alertSettings, reserveMethod: z.literal("none"), reserveAmount: z.null(), reserveDays: z.null() }),
  z.strictObject({ ...alertSettings, reserveMethod: z.literal("fixed"), reserveAmount: amount, reserveDays: z.null() }),
  z.strictObject({ ...alertSettings, reserveMethod: z.literal("expense_days"), reserveAmount: amount, reserveDays: z.number().int().min(1).max(365) }),
]);

export async function load(req: Request, res: Response) {
  try { res.json(await getCashRisk(getBusinessId(req))); }
  catch (error) { sendSafeError(res, error, "Failed to assess cash risk."); }
}

export async function save(req: Request, res: Response) {
  const parsed = policy.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "Provide a valid reserve amount, coverage period, alert horizon and cooldown." });
    return;
  }
  try { res.json(await saveCashRiskPolicy(getBusinessId(req), req.user!.id, parsed.data)); }
  catch (error) { sendSafeError(res, error, "Failed to save cash risk settings."); }
}
