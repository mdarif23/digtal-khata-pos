import z from "zod";
export const PAYMENT_ROW_METHODS = [
  "cash",
  "bangla_qr",
  "card",
  "due",
  "store_credit",
  "loyalty_points",
  "gift_card",
] as const;

export const paymentSchema = z.object({
  method: z.enum(PAYMENT_ROW_METHODS),
  amount: z.number().nonnegative().optional(),
  tendered: z.number().nonnegative().optional(),
  reference: z.string().trim().optional(),
});

/**
 * P3 Phase 1 (F1): named sale-level charges — delivery, service, packing.
 * Post-VAT additive components of finalTotal (approved decision D1): never
 * discounted, never taxed, never part of the per-line minimum-price floors.
 * Stored on sale_charges (not fake sale items) so product profitability is
 * unaffected by construction.
 */
export const saleChargeSchema = z.object({
  label: z.string().trim().min(1).max(120),
  amount: z.number().min(0).refine(
    (v) => Math.round(v * 100) === v * 100,
    "Charge amounts support up to 2 decimals.",
  ),
});

export const saleDiscountSchema = z.object({
  type: z.enum(["percentage", "fixed"]),
  value: z.number().min(0),
}).refine(({ type, value }) => type !== "percentage" || value <= 100, {
  path: ["value"], message: "A percentage discount cannot exceed 100%.",
});

// 1. Define what a single cart item should look like when sent to the DB
export const commissionSplitSchema = z.array(z.object({
  userId: z.number().int().positive(),
  shareBps: z.number().int().min(1).max(10_000),
})).min(1).max(10).refine(
  (shares) => shares.reduce((total, share) => total + share.shareBps, 0) === 10_000
    && new Set(shares.map((share) => share.userId)).size === shares.length,
  "Commission shares must total 100% with one share per salesperson.",
);

const cartItemPayloadSchema = z
  .object({
    variantId: z.number().int().positive("Variant ID is required"),
    salespersonUserId: z.number().int().positive().optional(),
    // Quantity in the ENTERED selling unit (base when uomConversionId is
    // absent). UOM lines may be fractional at the entered level (1.5 Box);
    // the server converts to whole base units authoritatively. Sold-by-weight
    // lines are fractional too — capped at 3 decimals (scale precision,
    // round-trip compare so legal decimals like 1.005 are not rejected).
    quantity: z
      .number()
      .positive("Quantity must be at least 1")
      .refine(
        (v) => Math.round(v * 1000) / 1000 === v,
        "Quantity supports up to 3 decimals.",
      ),
    unitPrice: z.number().nonnegative("Unit price cannot be negative"),
    discount: saleDiscountSchema.nullable(),
    serialNumbers: z.array(z.string().trim().min(1)).optional(),
    // P3 Phase 2 (F.2): explicit manual batch selection for batch-tracked
    // lines. The server re-validates ownership (variant + business +
    // location), availability and the expired-batch policy — the FEFO
    // default applies when absent. Ignored for serial-tracked and composite
    // lines.
    batchId: z.number().int().positive().nullish(),
    batchScan: z.uuid().optional(),
    markdownId: z.number().int().positive().nullish(),
    // UOM (migration 0062): the selling unit for this line. The server
    // resolves the authoritative factor/price — client values advisory.
    uomConversionId: z.number().int().positive().nullish(),
    // POS price override (Phase 6, migration 0063): replaces the DB selling
    // price FOR THIS LINE ONLY (never the variant row). The unit price is in
    // the ENTERED selling unit. Gated by pricing.price_override; the line is
    // still checked against the minimum floors and needs a reason when it
    // lands below one.
    priceOverride: z
      .object({
        unitPrice: z.number().min(0),
        reason: z.string().trim().max(300).optional(),
        clearance: z.boolean().optional(),
      })
      .nullish(),
  })
  .superRefine((data, ctx) => {
    // Phase 4 (Feature 10): fractional quantities are allowed here and the
    // SERVICE enforces the per-variant rule (identity lines must be whole
    // UNLESS the variant is sold by weight — sold_by_weight). UOM lines
    // still convert to whole base units in the service (INTEGER stock
    // invariant for allocated packaging).
    if (!Number.isFinite(data.quantity) || data.quantity <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["quantity"],
        message: "Quantity must be a positive number.",
      });
    }
  });

// 2. Define the full Payload schema
const counterDeliverySchema = z.object({
  zoneId: z.number().int().positive().optional(),
  quotedFee: z.number().min(0).max(99_999_999.99).multipleOf(0.01).optional(),
  name: z.string().trim().min(1, "Enter the delivery recipient").max(100),
  phone: z.string().trim().max(30).transform((phone) => phone.replace(/[\s()-]/g, "").replace(/^(?:\+?88)(?=01)/, ""))
    .pipe(z.string().regex(/^01\d{9}$/, "Enter a valid Bangladeshi mobile number")),
  address: z.string().trim().min(5, "Enter the full delivery address").max(250),
  instructions: z.string().trim().max(250).optional(),
});

export const createSalePayloadSchema = z.object({
  discountApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  creditApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  discountApprovalReason: z.string().trim().max(300).optional(),
  saleDate: z.coerce.date(),
  customerId: z.number().nullable(),
  delivery: counterDeliverySchema.optional(),
  payments: z.array(paymentSchema).min(1, "Select a payment method"),
  discount: saleDiscountSchema.nullable(),
  vatPercent: z.number().nullable(),

  // Coupon code (server-validated; discount applied by the backend).
  couponCode: z.string().trim().min(1).max(60).optional(),

  // Client-generated key (UUID) that makes checkout retries idempotent:
  // resubmitting the same key returns the original sale instead of
  // creating a duplicate. Scoped per business at the database level.
  idempotencyKey: z.string().trim().min(8).max(120).optional(),

  // Mandatory when a line lands below its minimum floor and the caller holds
  // pricing.below_minimum_override (Phase 6): the approval reason recorded on
  // the affected sale lines and in the audit log.
  belowMinimumReason: z.string().trim().max(300).optional(),
  pricingApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  reviewedTotal: z.number().min(0).multipleOf(0.01).optional(),

  // Phase 1: one-time manager approval token (from POST /api/manager-approval/
  // verify) required when pos_settings.approval_required gates the operation
  // (below-minimum pricing today; refund requests carry their own field).
  approvalToken: z.string().max(120).optional(),

  // Phase 5 (Feature 13): the SALESPERSON on this invoice (nullable =
  // unattributed; defaults to cashier for reporting fallback).
  salespersonUserId: z.number().int().positive().nullable().optional(),
  commissionSplit: commissionSplitSchema.optional(),

  // P3 Phase 1 (F1): named sale-level charges (see saleChargeSchema).
  charges: z.array(saleChargeSchema).max(20).optional(),

  // ✅ Add the items array here!
  items: z.array(cartItemPayloadSchema).min(1, "Cart cannot be empty"),
});

export const updateAvailableSerialSchema = z.object({
  currentSerial: z.string().trim().min(1).max(100),
  serialNumber: z.string().trim().min(1).max(100),
});

/**
 * P3 Phase 3 (E1-003): sale void. Only completed sales with zero prior
 * refunds may be voided (D11); the reason is mandatory and recorded
 * permanently on the sale row.
 */
export const cancelSaleRequestSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  /** One-time manager approval token when approval_required.sale_cancel is on. */
  approvalToken: z.string().max(120).optional(),
});
export type CancelSaleRequest = z.infer<typeof cancelSaleRequestSchema>;

export const saleRefundRequestSchema = z.object({
  idempotencyKey: z.uuid().optional(),
  reason: z.enum([
    "customer_request",
    "wrong_item",
    "damaged",
    "quality_issue",
    "other",
  ]),
  notes: z.string().trim().max(500).optional(),
  disposition: z.enum(["restock", "inspection", "damaged"]),
  /**
   * Per-line partial returns (UOM Phase 5, migration 0062): quantities are
   * BASE units (e.g. 3 pcs out of a Box-of-12 line). Absent = the full
   * remaining quantity of every listed line (legacy behavior). The engine
   * validates against received − previously returned. Fractional amounts
   * (0.25 kg of a sold-by-weight line) are legal — the engine caps them at
   * 3 decimals and the remaining-quantity math guards the rest.
   */
  quantities: z
    .array(
      z.object({
        saleItemId: z.number().int().positive(),
        // 0 = leave the line (E3-010 atomic multi-line selection; the
        // engine skips zero entries). This used to be .positive(), which
        // rejected the POS refund UI's deselected lines with a 400.
        quantity: z.number().min(0).refine(
          (v) => Math.round(v * 1000) / 1000 === v,
          "Quantity supports up to 3 decimals.",
        ),
      }),
    )
    .max(200)
    .optional(),
  /**
   * Restock selection for PARTIAL returns of serial-tracked lines: exactly
   * `quantity` serial ids per line; full-line returns keep the blanket
   * all-serials-of-the-line behavior.
   */
  serialIds: z
    .array(
      z.object({
        saleItemId: z.number().int().positive(),
        serialIds: z.array(z.number().int().positive()).max(500),
      }),
    )
    .max(200)
    .optional(),
  /**
   * How the money goes back. 'cash' = counter/drawer payout;
   * 'original_payment' = provider refund to the original instrument
   * (requires a captured payment intent for the sale and a provider with
   * refund support — the payout fires after the ledger commits and is
   * retryable; provider_refund_id stays NULL until it succeeds).
   */
  refundMethod: z.enum(["cash", "original_payment", "store_credit", "original_tenders"]).optional(),
  /**
   * Phase 1: one-time manager approval token, required when
   * pos_settings.approval_required.sale_refund is on. Consumed inside the
   * refund transaction.
   */
  approvalToken: z.string().max(120).optional(),
});

// 3. Export the TypeScript type for your payload
export type CreateSalePayload = z.infer<typeof createSalePayloadSchema>;
export type SaleRefundRequest = z.infer<typeof saleRefundRequestSchema>;
export type SaleChargeInput = z.infer<typeof saleChargeSchema>;
