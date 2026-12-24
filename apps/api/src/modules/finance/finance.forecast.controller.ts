import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope } from "../../middleware/location.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { forecastHorizons } from "./finance.forecast.calculations.js";
import {
  compareCashForecast, generateCashForecast, getCashForecastSnapshot, listCashForecasts, runCashSalesBacktest, saveCashForecast,
} from "./finance.forecast.service.js";

const horizon = z.enum(forecastHorizons).default("30");
const request = z.strictObject({ horizon, requestId: z.uuid() });
const id = z.coerce.number().int().positive().max(2_147_483_647);

async function businessScope(req: Request) {
  if (await getAssignedLocationScope(req) !== null) {
    throw new ForbiddenError("Consolidated cash forecasts require business-wide access.");
  }
  return getBusinessId(req);
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestError("Provide a supported forecast horizon or snapshot identifier.");
  return result.data;
}

export async function preview(req: Request, res: Response) {
  try { res.json(await generateCashForecast(await businessScope(req),parse(horizon,req.query.horizon))); }
  catch (error) { sendSafeError(res,error,"Failed to build the cash forecast."); }
}

export async function save(req: Request, res: Response) {
  try {
    const businessId = await businessScope(req);
    const input = parse(request,req.body);
    res.status(201).json(await saveCashForecast(businessId,req.user!.id,input.requestId,input.horizon));
  } catch (error) { sendSafeError(res,error,"Failed to save the cash forecast."); }
}

export async function list(req: Request, res: Response) {
  try { res.json({ rows: await listCashForecasts(await businessScope(req),parse(id.optional(),req.query.beforeId)) }); }
  catch (error) { sendSafeError(res,error,"Failed to load forecast snapshots."); }
}

export async function snapshot(req: Request, res: Response) {
  try { res.json(await getCashForecastSnapshot(await businessScope(req),parse(id,req.params.id))); }
  catch (error) { sendSafeError(res,error,"Failed to load the cash forecast snapshot."); }
}

export async function comparison(req: Request, res: Response) {
  try { res.json(await compareCashForecast(await businessScope(req),parse(id,req.params.id))); }
  catch (error) { sendSafeError(res,error,"Failed to compare the forecast with actual cash flow."); }
}

export async function backtest(req: Request, res: Response) {
  try { res.json(await runCashSalesBacktest(await businessScope(req))); }
  catch (error) { sendSafeError(res,error,"Failed to backtest cash receipts."); }
}
