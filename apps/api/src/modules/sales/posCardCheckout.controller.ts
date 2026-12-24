import type { Request, Response } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { getTerminalId } from "../../middleware/terminalContext.js";
import { resolveIntentProvider } from "../../services/payments/saleProviders.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as checkout from "./posCardCheckout.service.js";
import { createSalePayloadSchema } from "./schemas/sales.schema.js";

export async function availability(req: Request, res: Response) {
  try {
    const resolved = await resolveIntentProvider(getBusinessId(req), "sslcommerz");
    return res.json({
      enabled: !("error" in resolved) && resolved.posHostedCard === true,
      banglaQr: !("error" in resolved) && resolved.posBanglaQr === true,
    });
  } catch (error) {
    return sendSafeError(res, error, "Unable to load card checkout availability.");
  }
}

export async function start(req: Request, res: Response) {
  try {
    const parsed = createSalePayloadSchema.safeParse(req.body);
    const key = z.uuid().safeParse(parsed.data?.idempotencyKey);
    const payload = parsed.data;
    const payment = payload?.payments[0];
    if (!payload || !key.success || payload.payments.length !== 1
      || (payment?.method !== "card" && payment?.method !== "bangla_qr")
      || !payment.amount || payment.reference || payment.tendered !== undefined) {
      throw new BadRequestError("Verified checkout requires one card or Bangla QR payment for the cart total.");
    }
    if (((payload.discount?.value ?? 0) > 0 || payload.items.some((item) => (item.discount?.value ?? 0) > 0))
        && !callerHasPermission(req, "pos.apply_discount")) {
      throw new ForbiddenError("You do not have permission to apply discounts.");
    }
    if (payload.items.some((item) => item.priceOverride != null) && !callerHasPermission(req, "pricing.price_override")) {
      throw new ForbiddenError("You do not have permission to override prices.");
    }
    const origin = req.get("origin");
    if (!origin || !env.corsOrigins.includes(origin)) throw new ForbiddenError("Invalid register origin.");
    const result = await checkout.startCardCheckout({
      businessId: getBusinessId(req),
      locationId: getLocationId(req),
      cashierId: req.user!.id,
      terminalId: getTerminalId(req),
      origin,
      checkoutId: key.data,
      payload,
      paymentMethod: payment.method,
      allowBelowMinimum: callerHasPermission(req, "pricing.below_minimum_override"),
    });
    return res.json(await checkout.cardCheckoutView(result));
  } catch (error) {
    return sendSafeError(res, error, "Unable to start verified card checkout.");
  }
}

export async function refresh(req: Request, res: Response) {
  try {
    const key = z.uuid().safeParse(req.params.checkoutId);
    if (!key.success) throw new BadRequestError("Invalid card checkout ID.");
    const stored = await checkout.getCardCheckout(getBusinessId(req), getLocationId(req), key.data);
    return res.json(await checkout.cardCheckoutView(await checkout.reconcileCardCheckout(stored)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to refresh the card payment. Try again before charging the customer.");
  }
}

export async function callback(req: Request, res: Response) {
  const browserReturn = typeof req.query.tran === "string" ? req.query.tran : null;
  const body = req.body as { tran_id?: unknown; val_id?: unknown; status?: unknown } | undefined;
  const transactionId = browserReturn ?? body?.tran_id;
  if (typeof transactionId !== "string" || !/^POS[a-f0-9]{24}$/.test(transactionId)) {
    return res.sendStatus(400);
  }
  const stored = await checkout.findCardCheckoutByTransaction(transactionId);
  if (!stored) return res.sendStatus(404);
  const validationId = typeof body?.val_id === "string" && body.val_id.length <= 200
    && body.tran_id === transactionId ? body.val_id : undefined;
  const reportedUnpaid = body?.tran_id === transactionId
    && (body.status === "FAILED" || body.status === "CANCEL" || body.status === "CANCELLED");
  let unavailable = false;
  if (validationId || reportedUnpaid) {
    try {
      await checkout.reconcileCardCheckout(stored, validationId);
    } catch {
      unavailable = true;
    }
  }
  if (browserReturn) {
    const register = new URL("/", stored.origin);
    register.searchParams.set("cardCheckout", stored.checkoutId);
    return res.redirect(303, register.href);
  }
  return res.sendStatus(unavailable ? 503 : 200);
}
