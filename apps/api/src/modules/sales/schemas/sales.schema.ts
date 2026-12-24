import z from "zod";
import { saleInputV1 as createSalePayloadSchema, saleChargeSchema } from "@ezpos/contracts";

export { createSalePayloadSchema, saleChargeSchema };
export { PAYMENT_ROW_METHODS, paymentSchema, saleDiscountSchema, commissionSplitSchema } from "@ezpos/contracts";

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
