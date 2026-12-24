import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError } from "../../utils/handleError.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { sendSafeError } from "../../utils/safeError.js";
import { cashRiskHorizons } from "./finance.cashRisk.calculations.js";
import { getPlanningStock, previewFinancialPlanning } from "./finance.planning.service.js";

const amountFormat = /^\d{1,12}(?:\.\d{1,2})?$/;
const amount = z.string().refine((value) => amountFormat.test(value) && decimalToMinor(value) > 0n)
  .transform((value) => formatMinor(decimalToMinor(value)));
const date = z.iso.date();
const id = z.number().int().positive().max(2_147_483_647);
const payment = z.strictObject({ date, amount });
const labeledPayment = payment.extend({ label: z.string().trim().min(1).max(100) });
const clearance = z.strictObject({
  locationId: id, variantId: id, saleDate: date, collectionDate: date,
  quantity: z.number().gt(0).max(1_000_000).refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6),
  unitPrice: z.string().refine((value) => amountFormat.test(value) && decimalToMinor(value) <= 999_999_999_999n),
  collectedPercent: z.number().int().min(0).max(100),
}).refine((input) => input.collectionDate >= input.saleDate, { message: "Collection cannot precede the proposed sale." });
const forecastRequest = z.strictObject({
  horizon: z.enum(cashRiskHorizons).default("30"), kind: z.enum(["purchase", "reinvestment", "withdrawal"]).default("purchase"),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  options: z.array(z.strictObject({ name: z.string().trim().min(1).max(80), payments: z.array(payment).min(1).max(12) })).max(3).default([]),
  knownPayments: z.array(labeledPayment).max(20).default([]), benefits: z.array(labeledPayment).max(12).default([]), clearance: clearance.optional(),
}).refine((input) => !input.benefits.length || input.kind === "reinvestment", { message: "Enter potential cash benefits in a reinvestment plan." })
  .refine((input) => input.currency !== undefined || !(input.options.length || input.knownPayments.length || input.benefits.length || input.clearance),
    { message: "Provide the currency for the proposed amounts." });
const stockRequest = z.strictObject({ locationId: z.coerce.number().pipe(id), search: z.string().trim().max(100).optional() });

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new BadRequestError(`Invalid planning ${issue?.path.join(".") || "input"}. ${issue?.message ?? "Check the dates and amounts."}`);
  }
  return result.data;
}

export async function preview(req: Request, res: Response) {
  try { res.json(await previewFinancialPlanning(getBusinessId(req), parse(forecastRequest, req.body))); }
  catch (error) { sendSafeError(res, error, "Failed to evaluate the financial plan."); }
}

export async function stock(req: Request, res: Response) {
  try {
    const input = parse(stockRequest, req.query);
    res.json(await getPlanningStock(getBusinessId(req), input.locationId, input.search));
  } catch (error) { sendSafeError(res, error, "Failed to load inventory planning evidence."); }
}
