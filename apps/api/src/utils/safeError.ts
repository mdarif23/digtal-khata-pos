import type { Response } from "express";
import { isDatabaseUnavailable } from "../config/db.js";
import { noteApiFailure } from "../services/apiDiagnostics.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  StockShortageError,
  UnauthorizedError,
} from "./handleError.js";

/**
 * Maps known error classes to safe HTTP responses and never leaks internal
 * details (SQL messages, stack traces) for unexpected errors. The server
 * records a category alongside the request ID.
 *
 * New modules should use this instead of the legacy `handleError`, whose
 * fallback returns raw `err.message` to clients.
 */
export function sendSafeError(
  res: Response,
  err: unknown,
  fallbackMessage: string,
): Response {
  if (isDatabaseUnavailable(err)) {
    noteApiFailure(res, err, true);
    return res.status(503).json({
      success: false,
      code: "DATABASE_UNAVAILABLE",
      message: "The database is temporarily unavailable. Check the result before repeating a payment or sale.",
    });
  }
  if (matchesConstraint(err, "inventory_stock_transfer_hold")) {
    return res.status(409).json({ success: false, message: "Some of this stock is reserved for an approved transfer.", code: "TRANSFER_STOCK_HELD" });
  }
  if (matchesConstraint(err, "inventory_stock_pickup_hold")) {
    return res.status(409).json({ success: false, message: "Some of this stock is reserved for a pickup order.", code: "PICKUP_STOCK_HELD" });
  }
  if (isCardStockHoldConflict(err)) {
    return res.status(409).json({
      success: false,
      message: "Some of this stock is held for a pending card checkout.",
      code: "POS_CARD_STOCK_HELD",
    });
  }
  if (err instanceof BadRequestError) {
    return res
      .status(400)
      .json({ success: false, message: err.message });
  }
  if (err instanceof StockShortageError) {
    return res.status(404).json({
      success: false, message: err.message, code: "POS_STOCK_SHORTAGE",
      details: { variantId: err.variantId, available: Math.max(0, err.available) },
    });
  }
  if (err instanceof NotFoundError) {
    return res
      .status(404)
      .json({ success: false, message: err.message });
  }
  if (err instanceof UnauthorizedError) {
    return res
      .status(401)
      .json({ success: false, message: err.message });
  }
  if (err instanceof ForbiddenError) {
    return res.status(403).json({
      success: false,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.details ? { details: err.details } : {}),
    });
  }
  if (err instanceof ConflictError) {
    return res.status(409).json({
      success: false,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
    });
  }
  noteApiFailure(res, err);
  return res
    .status(500)
    .json({ success: false, message: fallbackMessage });
}

export function isCardStockHoldConflict(error: unknown): boolean {
  return matchesConstraint(error, "inventory_stock_pos_card_hold");
}

function matchesConstraint(error: unknown, constraint: string): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { constraint?: unknown; cause?: { constraint?: unknown } };
  return err.constraint === constraint || err.cause?.constraint === constraint;
}
