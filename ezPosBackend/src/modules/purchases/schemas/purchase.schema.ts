import { z } from "zod";
export const createPurchaseSchema = z.object({
  idempotencyKey: z.uuid().optional(),
  items: z
    .array(
      z.object({
        variantId: z.number().int().positive(),
        // Quantity + purchasePrice are in the ENTERED unit (uomConversionId,
        // null = the product's base unit). The server converts to base
        // authoritatively; client factors are never trusted.
        quantity: z.number().positive(),
        purchasePrice: z.number().nonnegative(),
        discount: z.number().nonnegative().default(0),
        tax: z.number().nonnegative().default(0),
        uomConversionId: z.number().int().positive().nullish(),
      }),
    )
    .min(1, "At least one purchase item is required"),
  supplierId: z.number().int().positive().nullable(),
  purchaseDate: z.coerce.date(),
  discount: z.number().nonnegative().default(0),
  /** Percentage discounts resolve to the fixed amount at creation; the
   *  stored discount is always the resolved payable amount. */
  discountBasis: z.enum(["fixed", "percentage"]).default("fixed"),
  tax: z.number().nonnegative().default(0),
  shippingCost: z.number().nonnegative().default(0),
  notes: z
    .string()
    .max(300, "Notes are too long")
    .optional()
    .or(z.literal(""))
    .transform((val) => (val?.trim() === "" ? null : val)),
}).superRefine((purchase, ctx) => {
  const subtotal = purchase.items.reduce((sum, item, index) => {
    const gross = item.quantity * item.purchasePrice;
    if (item.discount > gross) {
      ctx.addIssue({
        code: "custom",
        path: ["items", index, "discount"],
        message: "Line discount cannot exceed the line amount",
      });
    }
    return sum + gross - item.discount + item.tax;
  }, 0);

  const percentage = purchase.discountBasis === "percentage";
  if (purchase.discount > (percentage ? 100 : subtotal)) {
    ctx.addIssue({
      code: "custom",
      path: ["discount"],
      message: percentage
        ? "Purchase discount cannot exceed 100%"
        : "Purchase discount cannot exceed the items subtotal",
    });
  }
});
export type CreatePurchaseInput =
  z.output<typeof createPurchaseSchema>;
