import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError } from "../../utils/handleError.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { sendSafeError } from "../../utils/safeError.js";
import { getFinancingSchedules, saveFinancingSchedule } from "./finance.financing.service.js";
import { getFinancialIntelligence } from "./finance.intelligence.service.js";
import { backtestMatureSnapshots } from "./finance.forecast.service.js";

const days = z.enum(["30", "60", "90"]).default("30");
const loanId = z.coerce.number().int().positive().max(2_147_483_647);
const amount = z.string().regex(/^\d{1,12}(?:\.\d{1,2})?$/).transform((value) => formatMinor(decimalToMinor(value)));
const installment = z.strictObject({ date: z.iso.date(), principal: amount, interest: amount })
  .refine((row) => row.principal !== "0.00" || row.interest !== "0.00", { message: "Enter principal, interest, or both." });
const schedule = z.strictObject({
  revision: z.number().int().min(0).max(2_147_483_646), reference: z.string().trim().min(1).max(120),
  installments: z.array(installment).min(1).max(240).refine((rows) => new Set(rows.map((row) => row.date)).size === rows.length,
    { message: "Combine payments with the same due date into one installment." }),
});

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(`Invalid financial intelligence input. ${parsed.error.issues[0]?.message ?? "Check the dates and amounts."}`);
  return parsed.data;
}

export async function overview(req: Request, res: Response) {
  try { res.json(await getFinancialIntelligence(getBusinessId(req), parse(days, req.query.days))); }
  catch (error) { sendSafeError(res, error, "Failed to load financial intelligence."); }
}

export async function financing(req: Request, res: Response) {
  try { res.json(await getFinancingSchedules(getBusinessId(req))); }
  catch (error) { sendSafeError(res, error, "Failed to load financing schedules."); }
}

export async function snapshotBacktest(req: Request, res: Response) {
  try { res.json(await backtestMatureSnapshots(getBusinessId(req), parse(days, req.query.days))); }
  catch (error) { sendSafeError(res, error, "Failed to evaluate saved forecast accuracy."); }
}

export async function saveFinancing(req: Request, res: Response) {
  try { res.json(await saveFinancingSchedule(getBusinessId(req), parse(loanId, req.params.id), req.user!.id, parse(schedule, req.body))); }
  catch (error) { sendSafeError(res, error, "Failed to save the financing schedule."); }
}
