import { z } from "zod";

const quantity = z.number().min(0).max(2_147_483_647).refine(
  (value) => Math.round(value * 1000) / 1000 === value, "Use up to three decimal places.",
);
const positiveQuantity = quantity.refine((value) => value > 0, "Quantity must be greater than zero.");
const serial = z.string().trim().min(1).max(100);

export const createTransferSchema = z.object({
  requestId: z.uuid().optional(),
  fromLocationId: z.number().int().positive(),
  toLocationId: z.number().int().positive(),
  warehouseRequest: z.boolean().optional(),
  notes: z.string().trim().max(1000).optional(),
  items: z
    .array(
      z.object({
        variantId: z.number().int().positive(),
        quantity: positiveQuantity,
        uomConversionId: z.number().int().positive().optional(),
      }),
    )
    .min(1, "Add at least one item").max(500),
});

export const receiveTransferSchema = z.object({
  requestId: z.uuid().optional(),
  shipmentId: z.number().int().positive().optional(),
  items: z
    .array(
      z.object({
        itemId: z.number().int().positive(),
        quantity,
        expectedReceived: quantity.optional(),
        damaged: quantity.optional(),
        returned: quantity.optional(),
        dispositionSerials: z.array(z.string().trim().min(1).max(100)).max(500).optional(),
        receivedSerials: z.array(z.string().trim().min(1).max(100)).max(500).optional(),
      }),
    )
    .optional(),
  /** Phase 4: shortfall reasons keyed by item id (discrepancy recording). */
  reasons: z.record(z.string(), z.string().trim().max(500)).optional(),
  /**
   * Phase 4: force the transfer to 'received' despite shortfalls — every
   * outstanding unit becomes an explicit discrepancy row (never silent).
   */
  forceComplete: z.boolean().optional(),
});

export const shipTransferSchema = z.object({
  requestId: z.uuid().optional(),
  pickId: z.uuid().optional(),
  expectedDate: z.iso.date().optional(),
  items: z.array(z.object({ itemId: z.number().int().positive(), quantity: positiveQuantity })).min(1).max(500).optional(),
});

export const pickTransferSchema = z.object({
  items: z.array(z.object({ itemId: z.number().int().positive(), quantity: positiveQuantity,
    batchId: z.number().int().positive().optional(), serials: z.array(serial).min(1).max(500).optional(),
  })).min(1).max(500),
  packages: z.number().int().positive().max(10000).optional(),
  packageReference: z.string().trim().min(1).max(100).optional(),
  shipmentWeight: positiveQuantity.optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const approveTransferSchema = shipTransferSchema.pick({ items: true });
export const writeOffTransferExceptionSchema = z.object({ reason: z.string().trim().min(3).max(500) });
export const recoverTransferExceptionSchema = writeOffTransferExceptionSchema.extend({
  target: z.enum(["source", "destination"]),
});
export const reverseTransferSchema = z.object({ requestId: z.uuid().optional(), reason: z.string().trim().min(3).max(500),
  items: z.array(z.object({ itemId: z.number().int().positive(), quantity: positiveQuantity })).min(1).max(500),
});

export type CreateTransferInput = z.infer<typeof createTransferSchema>;
export type ReceiveTransferInput = z.infer<typeof receiveTransferSchema>;
export type ShipTransferInput = z.infer<typeof shipTransferSchema>;
export type ApproveTransferInput = z.infer<typeof approveTransferSchema>;
export type PickTransferInput = z.infer<typeof pickTransferSchema>;
export type ReverseTransferInput = z.infer<typeof reverseTransferSchema>;
