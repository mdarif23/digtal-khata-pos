import { z } from "zod";

export const REJECTION_CATEGORIES = [
  "damaged",
  "incorrect",
  "expired",
  "other",
] as const;

export const receiveItemsFormSchema = z.object({
  idempotencyKey: z.uuid().optional(),
  purchaseId: z.number().int().positive(),
  items: z.array(
    z
      .object({
        itemId: z.number().int().positive(),
        trackingType: z.enum(["none", "batch", "serial"]),
        // ACCEPTED quantity — the only quantity that enters inventory.
        receiveNow: z.number().finite().min(0),
        // Delivered but refused — recorded, never stocked or valued.
        // (Required: the page's form defaults always provide 0.)
        rejectedQuantity: z.number().finite().min(0),
        rejectionCategory: z.enum(REJECTION_CATEGORIES).optional(),
        rejectionReason: z.string().max(300).optional(),
        // Required whenever this line accepts more than the outstanding
        // quantity (over-receiving — within tolerance or approved).
        overReceiveReason: z.string().max(300).optional(),
        unitCost: z.number().finite().min(0),
        sellingPrice: z.number().finite().min(0),
        batches: z.array(
          z.object({
            batchNumber: z.string().trim().min(1).max(100),
            quantity: z.number().min(1),
            manufacturedDate: z.date().nullable(),
            expiryDate: z.date().nullable(),
            manufacturerLot: z.object({
              manufacturer: z.string().trim().min(1).max(160),
              lotNumber: z.string().trim().min(1).max(100),
            }).optional(),
          }),
        ),
        serialNumbers: z.array(
          z.string().min(1, "Serial number cannot be empty"),
        ),
        // Supplier warranty (migration 0064): optional per-line terms
        // captured while receiving; the warranty start date is the first
        // receive date. Mirrors the backend receiveItem.schema.ts warranty
        // object (the backend defaults durationUnit/provider when omitted).
        warranty: z
          .object({
            duration: z.number().int().positive().max(360),
            durationUnit: z.enum(["days", "months", "years"]),
            provider: z.enum([
              "manufacturer",
              "seller",
              "distributor",
              "supplier",
              "third_party",
            ]),
            terms: z.string().max(5000).nullish(),
          })
          .optional(),
        // UOM (migration 0062): the packaging unit receiveNow,
        // rejectedQuantity and batches are entered in. Null/absent = the
        // product's base unit — the server converts authoritatively and
        // re-validates the cross-field sums for package units.
        uomConversionId: z.number().int().positive().nullish(),
      })
      .superRefine((data, ctx) => {
        if (
          data.trackingType === "serial" &&
          !Number.isInteger(data.receiveNow)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["receiveNow"],
            message: "Serial-tracked quantities must be whole numbers.",
          });
        }
        if (data.trackingType === "serial" && data.receiveNow > 0) {
          if (data.serialNumbers.length !== data.receiveNow) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["serialNumbers"],
              message: `Quantity is ${data.receiveNow}, but you provided ${data.serialNumbers.length} serial numbers.`,
            });
          }
        }
        if (data.trackingType === "batch" && data.receiveNow > 0) {
          const totalBatchQty = data.batches.reduce(
            (sum, b) => sum + b.quantity,
            0,
          );
          if (totalBatchQty !== data.receiveNow) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["batches"],
              message: `Batch total quantity (${totalBatchQty}) must equal receive quantity (${data.receiveNow}).`,
            });
          }
        }
        if (data.rejectedQuantity > 0) {
          if (!data.rejectionCategory) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["rejectionCategory"],
              message: "A rejection category is required for rejected goods.",
            });
          }
          if (!data.rejectionReason?.trim()) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["rejectionReason"],
              message: "A rejection reason is required for rejected goods.",
            });
          }
        }
        for (const [index, batch] of data.batches.entries()) {
          if (batch.expiryDate && batch.manufacturedDate && batch.expiryDate < batch.manufacturedDate) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["batches", index, "expiryDate"],
              message: "Expiry date cannot be before the manufacturing date.",
            });
          }
        }
      }),
  ).min(1, "At least one purchase item is required"),
  paymentAmount: z.number().finite().min(0),
  paymentMethod: z.enum([
    "cash",
    "bank_transfer",
    "cheque",
    "card",
    "other",
  ]),
  paymentNotes: z.string().max(300),
  externalReference: z.string().trim().max(120).transform((value) => value || undefined).optional(),
  approvalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
});
export type ReceiveItemsFormValues = z.infer<typeof receiveItemsFormSchema>;
