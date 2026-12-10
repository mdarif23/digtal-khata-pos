import express from "express";
import { z } from "zod";
import { financialLossPolicySchema } from "../../db/schema/financialLossPolicy.js";
import type { Request, Response } from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
} from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import {
  getPosSettings,
  updatePosSettings,
} from "./posSettings.service.js";

const router = express.Router();

const read = [
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
] as const;
// Changing checkout policy is a business-settings decision, not a
// location-level one — settings.edit + full access, like register management.
const manage = [
  ...read,
  requireFullAccess,
  requirePermission("settings.edit"),
] as const;

const approvalRequiredSchema = z
  .object({
    sale_refund: z.boolean().optional(),
    sale_cancel: z.boolean().optional(),
    cash_movement: z.boolean().optional(),
    inventory_adjustment: z.boolean().optional(),
    below_minimum_price: z.boolean().optional(),
  })
  .strict();

const embeddedBarcodeSchema = z
  .object({
    prefixes: z.array(z.string().regex(/^\d{1,3}$/)).min(1).max(5),
    pluLength: z.number().int().min(1).max(12),
    valueLength: z.number().int().min(1).max(12),
    decimals: z.number().int().min(0).max(6),
    mode: z.enum(["weight", "price"]),
    hasCheckDigit: z.boolean(),
  })
  .strict();

const inventoryThresholds = z.strictObject({
  recountQuantity: z.number().positive().max(1_000_000_000).optional(),
  approvalQuantity: z.number().positive().max(1_000_000_000).optional(),
  approvalCost: z.number().positive().max(1_000_000_000).optional(),
  cycleCountDays: z.number().int().min(1).max(3650).optional(),
});
const thresholdOverrides = z.record(z.string().regex(/^[1-9]\d{0,9}$/), inventoryThresholds)
  .refine((value) => Object.keys(value).length <= 500, "Use at most 500 overrides.");
const patchSchema = z
  .object({
    requireTerminal: z.boolean().optional(),
    allowMultipleDrawerSessions: z.boolean().optional(),
    requireOpenDrawer: z.boolean().optional(),
    approvalRequired: approvalRequiredSchema.optional(),
    registerReconciliationPolicy: z.strictObject({
      blindClose: z.boolean(),
      shortageThreshold: z.number().min(0).max(10_000_000),
      overageThreshold: z.number().min(0).max(10_000_000),
    }).nullable().optional(),
    inventoryLossPolicy: z.strictObject({
      defaults: inventoryThresholds.optional(),
      locations: thresholdOverrides.optional(),
      categories: thresholdOverrides.optional(),
    }).nullable().optional(),
    embeddedBarcode: embeddedBarcodeSchema.nullable().optional(),
    financialLossPolicy: financialLossPolicySchema.nullable().optional(),
    // P3 Phase 1 (F4): months until granted store credit expires; null = no
    // expiry. Positive whole months only.
    storeCreditExpiryMonths: z
      .number()
      .int()
      .min(1)
      .max(240)
      .nullable()
      .optional(),
    // P3 Phase 2 (D7): expired-batch selling policy.
    expiredBatchPolicy: z.enum(["block", "allow_with_approval"]).optional(),
    // P3 Phase 2 (F.5): near-expiry notification window in days.
    expiryWarningDays: z.number().int().min(1).max(365).optional(),
  })
  .refine(
    (v) =>
      v.requireTerminal !== undefined ||
      v.allowMultipleDrawerSessions !== undefined ||
      v.requireOpenDrawer !== undefined ||
      v.approvalRequired !== undefined ||
      v.registerReconciliationPolicy !== undefined ||
      v.inventoryLossPolicy !== undefined ||
      v.financialLossPolicy !== undefined ||
      v.embeddedBarcode !== undefined ||
      v.storeCreditExpiryMonths !== undefined ||
      v.expiredBatchPolicy !== undefined ||
      v.expiryWarningDays !== undefined,
    { message: "Nothing to update." },
  );

router.get("/api/pos-settings", ...read, async (req: Request, res: Response) => {
  try {
    const settings = await getPosSettings(getBusinessId(req));
    res.status(200).json({ data: settings });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load POS settings.");
  }
});

router.patch(
  "/api/pos-settings",
  ...manage,
  async (req: Request, res: Response) => {
    try {
      const parsed = patchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          message: "Invalid POS settings.",
          errors: parsed.error.flatten(),
        });
      }
      const settings = await updatePosSettings(getBusinessId(req), parsed.data, req.user!.id);
      res.status(200).json({ data: settings });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to update POS settings.");
    }
  },
);

export default router;
