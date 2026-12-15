import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError } from "../../utils/handleError.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { sendSafeError } from "../../utils/safeError.js";
import { cashRiskHorizons } from "./finance.cashRisk.calculations.js";
import { scenarioMovements } from "./finance.scenario.calculations.js";
import { listFinancialScenarios, previewFinancialScenarios, saveFinancialScenario } from "./finance.scenario.service.js";

const id = z.number().int().min(1).max(2_147_483_647);
const date = z.iso.date();
const currency = z.string().regex(/^[A-Z]{3}$/);
const horizon = z.enum(cashRiskHorizons);
const amount = z.string().refine((value) => /^\d{1,12}(?:\.\d{1,2})?$/.test(value) && decimalToMinor(value) > 0n)
  .transform((value) => formatMinor(decimalToMinor(value)));
const reschedule = z.strictObject({ id: z.string().trim().min(1).max(100), originalDate: date, agreedDate: date })
  .refine(({ originalDate, agreedDate }) => agreedDate > originalDate, { message: "The agreed supplier date must follow its scheduled date." });
const assumptions = z.strictObject({
  salesChangePercent: z.number().int().min(-100).max(500),
  collectionShiftDays: z.number().int().min(-90).max(90),
  settlementDelayDays: z.number().int().min(0).max(90),
  movements: z.array(z.strictObject({ kind: z.enum(Object.keys(scenarioMovements) as (keyof typeof scenarioMovements)[]), date, amount, note: z.string().trim().max(120) })).max(30),
  supplierReschedules: z.array(reschedule).max(20).refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length,
    { message: "Select each supplier payment once." }),
});
const previewInput = z.strictObject({ horizon, currency: currency.optional(), custom: assumptions.optional(),
  savedIds: z.array(id).max(3).refine((ids) => new Set(ids).size === ids.length).default([]) })
  .refine((input) => !input.custom?.movements.length || input.currency !== undefined, { message: "Provide a currency for hypothetical amounts." });
const saveInput = z.strictObject({ name: z.string().trim().min(1).max(80), currency, horizon, assumptions, requestId: z.uuid() });

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new BadRequestError(`Invalid scenario ${issue?.path.join(".") || "input"}. ${issue?.message ?? "Check the assumptions."}`);
  }
  return result.data;
}

export async function preview(req: Request, res: Response) {
  try { res.json(await previewFinancialScenarios(getBusinessId(req), parse(previewInput, req.body))); }
  catch (error) { sendSafeError(res, error, "Failed to compare financial scenarios."); }
}

export async function list(req: Request, res: Response) {
  try {
    const before = parse(z.coerce.number().pipe(id).optional(), req.query.before);
    res.json(await listFinancialScenarios(getBusinessId(req), before));
  } catch (error) { sendSafeError(res, error, "Failed to load saved financial scenarios."); }
}

export async function save(req: Request, res: Response) {
  try { res.status(201).json(await saveFinancialScenario(getBusinessId(req), req.user!.id, parse(saveInput, req.body))); }
  catch (error) { sendSafeError(res, error, "Failed to save the financial scenario."); }
}
