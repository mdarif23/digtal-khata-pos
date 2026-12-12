import { z } from "zod";
import { gtinCheckDigitIsValid } from "../../barcodes/barcodes.validation.js";
const serialNumberSchema = z.object({
  serial: z.string().min(1, { message: "Serial number is required" }),
});
const variantSchema = z.object({
  id: z.number().int().optional(),
  /** Phase 4 (Feature 10): weight-selling flag. */
  soldByWeight: z.boolean().optional(),
  options: z
    .array(
      z.object({
        typeId: z.number().int(),
        typeName: z.string(),
        optionId: z.number().int(),
        value: z.string(),
      }),
    )
    .optional(),
  sku: z.string().max(100),
  barcode: z
    .string()
    .max(100)
    .nullable()
    .transform((val) => (val?.trim() === "" ? null : val))
    // Format-aware validation: a GTIN-shaped code (digits-only, EAN-8 /
    // UPC-A / EAN-13 length) must carry a valid GS1 check digit — a bad
    // check digit means the printed symbol would never scan back to this
    // record. Free-form codes (CODE128/CODE39) pass untouched.
    .refine(
      (val) =>
        val === null ||
        !/^\d{8}$|^\d{12}$|^\d{13}$/.test(val) ||
        gtinCheckDigitIsValid(val),
      {
        message:
          "Invalid check digit — this looks like an EAN-8/UPC-A/EAN-13 code but fails GS1 validation. Verify the number or use it as a CODE128/CODE39 code instead.",
      },
    ),
  sellingPrice: z.coerce.number().min(0),
  alertQuantity: z.coerce.number().min(0),
  isDefault: z.boolean(),
  status: z.enum(["active", "inactive"]),
  imageUrl: z.string().url("Invalid URL").nullable(),
  imageFile: z.instanceof(File).nullable(),
  batchNumber: z.string().max(100),
  purchasePrice: z.coerce.number().min(0),
  quantity: z.coerce.number().min(0),
  weight: z.coerce.number().min(0).nullable().optional(),
  weightUnit: z.enum(["kg", "g", "lb", "oz"]).nullish(),
  expiryDate: z.date().nullable(),
  serialNumbers: z.array(serialNumberSchema).optional(),
});

export const gallerySchema=z.object({
 revision:z.number().int().nonnegative(),
 items:z.array(z.object({
 scope:z.string().regex(/^(p|[vo]:[1-9]\d*|n:\d+(,\d+)*)$/),
 id:z.union([z.string().uuid(),z.string().regex(/^legacy-[pv]-\d+$/)]),
 alt:z.string().max(250),caption:z.string().max(500),visible:z.boolean(),primary:z.boolean(),
 preview:z.string().optional()
 })).max(3000)
})
export const productSchema = z
  .object({
    name: z.string().min(1, { message: "Product name is required" }).max(100),
    categoryId: z.number().int().nullable(),
    brandId: z.number().int().nullable(),
    unitId: z
      .number()
      .int()
      .nullable()
      .refine((val) => val !== null, {
        message: "Product Unit is required. Please select a product unit",
      }),
    description: z.string().max(120),
    productType: z.enum(["physical", "service", "digital"]),
    hasVariants: z.boolean(),
    trackingType: z
      .enum(["none", "batch", "serial"])
      .nullable()
      .refine((val) => val !== null, {
        message: "Tracking type is required. Please select a tracking type",
      }),
    batchManufactureDateRequired: z.boolean().optional(),
    batchExpiryDateRequired: z.boolean().optional(),
    supplierId: z.number().int().nullable(),
    status: z.enum(["draft", "active", "inactive"]),
    gallery: gallerySchema.optional(),
    imageUrl: z.string().url().nullable(),
    imageFile: z.instanceof(File).nullable(),
    source: z.enum(["purchase", "opening"]),
    // Shipping & packaging defaults (online order management §6.4). Optional —
    // legacy payloads and products stay valid without them.
    shippingWeightKg: z.coerce.number().min(0).nullable().optional(),
    shippingLengthCm: z.coerce.number().min(0).nullable().optional(),
    shippingWidthCm: z.coerce.number().min(0).nullable().optional(),
    shippingHeightCm: z.coerce.number().min(0).nullable().optional(),
    packagingInstructions: z.string().max(1000).nullable().optional(),
    handlingInstructions: z.string().max(1000).nullable().optional(),
    isFragile: z.boolean().optional(),
    variants: z.array(variantSchema),
  })
  .superRefine((data, ctx) => {
    if (data.hasVariants) {
      if (data.variants.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["variants"],
          message: "Add at least one variant if the product has variants",
        });
      }
      data.variants.forEach((variant, index) => {
        if (!variant.options?.length) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "options"],
            message: "Variant options are required",
          });
        }
      });
    }
    data.variants.forEach((variant, index) => {
      const openingRequiredFields = [
        { key: "quantity" as const, label: "Quantity" },
        { key: "purchasePrice" as const, label: "Purchase Price" },
        { key: "batchNumber" as const, label: "Batch Number" },
      ];
      if (data.source === "opening") {
        openingRequiredFields.forEach(({ key, label }) => {
          if (!variant[key]) {
            if (
              (data.trackingType === "serial" && key === "quantity") ||
              (data.trackingType !== "batch" && key === "batchNumber")
            ) {
              return;
            }
            ctx.addIssue({
              code: "custom",
              path: ["variants", index, key],
              message: `${label} is required for opening stock`,
            });
          }
        });
      }
      if (data.source === "purchase") {
        if (variant.quantity && variant.quantity > 0) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "quantity"],
            message:
              "Quantity must be 0 when registering a product for future purchase.",
          });
        }
      }
    });
    // data.variants.map((variant, index) => {
    //   if (variant.serialNumbers.length === 0) {
    //     ctx.addIssue({
    //       code: "custom",
    //       path: ["variants", index, "serialNumber"],
    //       message:
    //         "Add Serial number if the product has serial number or remove it if not required",
    //     });
    //   }
    // });
  });
export type ProductType = z.infer<typeof productSchema>;
export type VariantType = z.infer<typeof variantSchema>;
