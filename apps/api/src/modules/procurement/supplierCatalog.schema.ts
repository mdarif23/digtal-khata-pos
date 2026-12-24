import { z } from "zod";

export const catalogId = z.number().int().positive().max(2147483647);
const decimal = (digits: number, places: number) =>
  z.number().nonnegative().refine((value) =>
    new RegExp(`^\\d{1,${digits}}(?:\\.\\d{1,${places}})?$`).test(String(value)),
    "Use a value within the supported precision.",
  );
const money = decimal(10, 2);
export const offerQuantity = decimal(8, 6).refine((value) => value > 0, "Enter a positive quantity.");
const optionalText = (max: number) => z.string().trim().min(1).max(max).nullable();

const offerSchema = z.strictObject({
  uomConversionId: catalogId.nullable(),
  minimumQuantity: offerQuantity.nullable(),
  orderIncrement: offerQuantity.nullable(),
  quotedPrice: decimal(12, 2).nullable(),
  quotedOn: z.iso.date().nullable(),
  validThrough: z.iso.date().nullable(),
  priceTiers: z.array(z.strictObject({ minimumQuantity: offerQuantity, unitPrice: decimal(12, 2) }))
    .max(20).refine((tiers) => new Set(tiers.map((tier) => tier.minimumQuantity)).size === tiers.length,
      "Use a different minimum quantity for each price tier.")
    .transform((tiers) => [...tiers].sort((a, b) => a.minimumQuantity - b.minimumQuantity))
    .optional(),
}).refine(({ quotedPrice, quotedOn, validThrough }) =>
  (quotedPrice === null) === (quotedOn === null) &&
  (validThrough === null || (quotedOn !== null && validThrough >= quotedOn)),
  "Set a quote date with the price and a validity date on or after the quote date.",
).refine(({ quotedPrice, priceTiers }) => quotedPrice !== null || !priceTiers?.length,
  "Set a base quote before adding quantity tiers.");

export const supplierProductInput = z.strictObject({
  supplierCode: optionalText(100),
  supplierName: optionalText(150),
  supplierBarcode: optionalText(100),
  availability: z.enum(["unknown", "available", "unavailable", "discontinued"]),
  availabilityCheckedOn: z.iso.date().nullable(),
  leadTimeDays: z.number().int().min(0).max(365).nullable(),
  notes: optionalText(1000),
  offers: z.array(offerSchema).min(1).max(30),
}).superRefine((input, ctx) => {
  if ((input.availability === "unknown") !== (input.availabilityCheckedOn === null)) {
    ctx.addIssue({ code: "custom", path: ["availabilityCheckedOn"], message: "Set the evidence date for known availability." });
  }
  if (new Set(input.offers.map((offer) => offer.uomConversionId)).size !== input.offers.length) {
    ctx.addIssue({ code: "custom", path: ["offers"], message: "Each purchase unit can be listed once." });
  }
});

export const supplierTermsInput = z.strictObject({
  paymentTermDays: z.number().int().min(0).max(365).nullable(),
  standardDeliveryFee: money.nullable(),
  freeDeliveryMinimum: money.nullable(),
  advancePaymentPercent: decimal(3, 2).refine((value) => value <= 100).nullable(),
  returnPolicy: optionalText(1000),
  servesCurrentLocation: z.boolean(),
});

export const preferenceInput = z.strictObject({
  scope: z.enum(["business", "product", "variant"]),
  targetId: catalogId.nullable(),
  atLocation: z.boolean(),
  preferred: z.boolean(),
}).refine(({ scope, targetId }) => (scope === "business") === (targetId === null), "Choose a product or variant for this scope.");

export type SupplierProductInput = z.infer<typeof supplierProductInput>;
export type SupplierTermsInput = z.infer<typeof supplierTermsInput>;
export type PreferenceInput = z.infer<typeof preferenceInput>;
