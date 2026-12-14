import type { Request, Response } from "express";
import { z } from "zod";
import * as salesService from "./sales.service.js";
import { getBusinessId } from "../../middleware/business.js";
import { getTerminalId } from "../../middleware/terminalContext.js";
import { getAssignedLocationScope, getLocationId } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { listCounterDeliveryZones } from "../commerce/deliveryZones.service.js";
import { saleDiscountSchema } from "./schemas/sales.schema.js";

const exchangeSchema = z.object({
  websiteExchangeId:z.string().uuid().optional(),
  returns: z
    .array(z.object({ saleItemId: z.number().int().positive() }))
    .min(1)
    .max(50),
  replacements: z
    .array(
      z.object({
        variantId: z.number().int().positive(),
        // ENTERED quantity — fractional allowed only with a packaging unit.
        quantity: z.number().positive(),
        discount: saleDiscountSchema.nullable().optional(),
        uomConversionId: z.number().int().positive().nullish(),
      }),
    )
    .min(1)
    .max(50)
    // Identity lines stay integer (legacy contract).
    .refine(
      (items) =>
        items.every(
          (i) => i.uomConversionId != null || Number.isInteger(i.quantity),
        ),
      { message: "Quantity must be a whole number." },
    ),
  additionalPayments: z
    .array(
      z.object({
        method: z.enum(["cash", "bangla_qr", "card"]),
        amount: z.number().positive(),
        reference: z.string().trim().max(100).nullable().optional(),
        tendered: z.number().nonnegative().nullable().optional(),
      }),
    )
    .max(5)
    .optional(),
  refundMethod: z.enum(["cash", "original_payment"]).optional(),
  reason: z.enum([
    "customer_request",
    "wrong_item",
    "damaged",
    "quality_issue",
    "other",
  ]),
  notes: z.string().trim().max(500).optional(),
  disposition: z.enum(["restock", "inspection", "damaged"]),
  idempotencyKey: z.string().trim().min(8).max(120).optional(),
  approvalToken: z.string().max(120).optional(),
  discountApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  discountApprovalReason: z.string().trim().max(300).optional(),
});

export async function createExchange(req: Request, res: Response) {
  try {
    const saleId = Number(req.params.id);
    if (!Number.isInteger(saleId) || saleId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid sale ID." });
    }
    const parsed = exchangeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid exchange data.",
        errors: parsed.error.flatten(),
      });
    }
    if (parsed.data.replacements.some((item) => (item.discount?.value ?? 0) > 0) &&
        !callerHasPermission(req, "pos.apply_discount")) {
      throw new ForbiddenError("You do not have permission to apply discounts.");
    }
    const result = await salesService.createSaleExchange(
      getBusinessId(req),
      saleId,
      req.user?.id ?? null,
      parsed.data,
      getTerminalId(req),
      await getAssignedLocationScope(req),
    );
    return res
      .status(result.replayed ? 200 : 201)
      .json({ success: true, data: result });
  } catch (err) {
    if (err instanceof salesService.ExchangeSettlementError) {
      return res.status(400).json({ success: false, message: err.message, code: "EXCHANGE_SETTLEMENT_CHANGED", difference: err.difference });
    }
    return sendSafeError(res, err, "Unable to create the exchange.");
  }
}

const quoteSchema = z.object({
  deliveryZoneId: z.number().int().positive().optional(),
  items: z
    .array(
      z.object({
        variantId: z.number().int().positive(),
        // Entered quantity, including fractional weight and selling units.
        quantity: z.number().positive().refine(
          (v) => Math.round(v * 1000) / 1000 === v,
          "Quantity supports up to 3 decimals.",
        ),
        discount: saleDiscountSchema.nullable().optional(),
        uomConversionId: z.number().int().positive().nullish(),
        // Selected stock determines the inventory cost for the margin quote.
        batchId: z.number().int().positive().nullish(),
        markdownId: z.number().int().positive().nullish(),
        serialNumbers: z.array(z.string().trim().min(1).max(200)).max(2000).optional(),
        // Phase 6 preview: the quoted total reflects a permitted price
        // override before checkout (the createSale gate still applies).
        priceOverride: z
          .object({
            unitPrice: z.number().min(0),
            reason: z.string().trim().max(300).optional(),
            clearance: z.boolean().optional(),
          })
          .nullish(),
      }),
    )
    .min(1)
    .max(200),
  cartDiscount: saleDiscountSchema.nullable().optional(),
  vatPercent: z.number().min(0).max(100).nullable().optional(),
  couponCode: z.string().trim().min(1).max(60).nullable().optional(),
  customerId: z.number().int().positive().nullable().optional(),
  // P3 Phase 1 (F1): quote preview must price sale-level charges exactly
  // like checkout — same shape, same post-VAT additive treatment (D1).
  charges: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(120),
        amount: z.number().min(0),
      }),
    )
    .max(20)
    .optional(),
});

export async function previewPromotionProfitability(req: Request, res: Response) {
  try {
    const parsed = quoteSchema.omit({ charges: true, deliveryZoneId: true }).extend({
      items: z.array(quoteSchema.shape.items.element.omit({ priceOverride: true, markdownId: true }).extend({
        quantity: quoteSchema.shape.items.element.shape.quantity.max(10_000),
      })).min(1).max(100),
      sellingCosts: z.object({
        fixedTotal: z.number().min(0).max(9_999_999_999.99),
        feePercent: z.number().min(0).max(99.99).multipleOf(0.01),
      }).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid promotion cart." });
    const { sellingCosts, ...cart } = parsed.data;
    const data = await salesService.quoteSaleTotals(getBusinessId(req), getLocationId(req), cart, true, { sellingCosts });
    return res.json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to preview promotion profitability.");
  }
}

export async function quote(req: Request, res: Response) {
  try {
    const parsed = quoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid quote data.",
        errors: parsed.error.flatten(),
      });
    }
    const totals = await salesService.quoteSaleTotals(
      getBusinessId(req),
      getLocationId(req),
      parsed.data,
      callerHasPermission(req, "products.view_cost"),
    );
    return res.status(200).json({ success: true, data: totals });
  } catch (err) {
    return sendSafeError(res, err, "Unable to quote the cart.");
  }
}

export async function counterDeliveryZones(req: Request, res: Response) {
  try {
    const data = await listCounterDeliveryZones(getBusinessId(req));
    return res.json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to load delivery zones.");
  }
}
