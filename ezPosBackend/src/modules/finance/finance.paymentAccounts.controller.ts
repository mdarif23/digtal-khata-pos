import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as service from "./finance.paymentAccounts.service.js";
import { paymentAccountBalanceQuery, paymentAccountCheckSchema, paymentAccountTransferSchema, paymentMethodMappingSchema } from "./finance.schema.js";

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid payment account request.");
  return result.data;
}

const accountId = z.coerce.number().int().positive().max(2_147_483_647);

export async function listBalances(req: Request, res: Response) {
  try {
    const { asOf } = parse(paymentAccountBalanceQuery, req.query);
    res.json(await service.listRecordedPaymentBalances(getBusinessId(req), asOf));
  } catch (error) { sendSafeError(res, error, "Failed to load payment account balances."); }
}

export async function listChecks(req: Request, res: Response) {
  try {
    const rows = await service.listPaymentAccountChecks(getBusinessId(req), parse(accountId, req.params.id));
    res.json({ rows });
  } catch (error) { sendSafeError(res, error, "Failed to load payment account checks."); }
}

export async function recordCheck(req: Request, res: Response) {
  try {
    const input = parse(paymentAccountCheckSchema, req.body);
    res.status(201).json(await service.reconcilePaymentAccount(getBusinessId(req), req.user!.id, parse(accountId, req.params.id), input));
  } catch (error) { sendSafeError(res, error, "Failed to record the payment account check."); }
}

export async function listMappings(req: Request, res: Response) {
  try {
    res.json({ rows: await service.listPaymentMethodMappings(getBusinessId(req)) });
  } catch (error) { sendSafeError(res, error, "Failed to load payment method mappings."); }
}

export async function setMapping(req: Request, res: Response) {
  try {
    res.json(await service.setPaymentMethodMapping(getBusinessId(req), req.user!.id, parse(paymentMethodMappingSchema, req.body)));
  } catch (error) { sendSafeError(res, error, "Failed to update the payment method mapping."); }
}

export async function recordTransfer(req: Request, res: Response) {
  try {
    const transfer = await service.recordPaymentAccountTransfer(getBusinessId(req), req.user!.id, parse(paymentAccountTransferSchema, req.body));
    res.status(transfer.replayed ? 200 : 201).json(transfer);
  } catch (error) { sendSafeError(res, error, "Failed to record the transfer."); }
}
