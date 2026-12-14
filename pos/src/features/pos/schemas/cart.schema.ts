import { z } from "zod";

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
 * Post-VAT additive components of finalTotal (mirrors the backend
 * saleChargeSchema); the server re-validates and re-prices authoritatively.
 */
export const saleChargeSchema = z.object({
  label: z.string().trim().min(1).max(120),
  amount: z.number().min(0),
});
export type SaleCharge = z.infer<typeof saleChargeSchema>;

const counterDeliverySchema = z.object({
  zoneId: z.number({ error: "Choose a delivery zone" }).int().positive(),
  name: z.string().trim().min(1, "Enter the delivery recipient").max(100, "Use 100 characters or fewer"),
  phone: z.string().trim().refine((phone) => /^01\d{9}$/.test(phone.replace(/[\s()-]/g, "").replace(/^(?:\+?88)(?=01)/, "")),
    "Enter a valid Bangladeshi mobile number"),
  address: z.string().trim().min(5, "Enter the full delivery address").max(250, "Use 250 characters or fewer"),
  instructions: z.string().trim().max(250, "Use 250 characters or fewer").optional(),
});

export const cartSchema = z
  .object({
    saleDate: z.date({ message: "Sale date is required" }),
    customerId: z.number().nullable(),
    delivery: counterDeliverySchema.optional(),
    /** Phase 5 (Feature 13): salesperson attribution (null = cashier fallback). */
    salespersonUserId: z.number().nullable().optional(),
    payments: z.array(paymentSchema).min(1, "Select a payment method"),
    discount: z
      .object({
        type: z.enum(["percentage", "fixed"]),
        value: z.number().min(0),
      })
      .nullable(),
    vatPercent: z.number().nullable(),
    // Coupon entry (Module 6): optional so the resolver keeps the value the
    // CouponInput writes — without it zod strips the field and createSale
    // never sees the code even though the quote preview showed it.
    couponCode: z.string().trim().max(60).optional(),
    // P3 Phase 1 (F1): named sale-level charges edited on the cart.
    charges: z.array(saleChargeSchema).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    data.payments.forEach((p, i) => {
      const amount = p.amount ?? 0;

      if (
        (p.method === "bangla_qr" || p.method === "card") &&
        amount > 0 &&
        (p.reference ?? "").length < 6
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["payments", i, "reference"],
          message: "Transaction ID must be at least 6 characters",
        });
      }

      if (p.method === "due" && amount > 0 && data.customerId == null) {
        ctx.addIssue({
          code: "custom",
          path: ["payments", i, "amount"],
          message: "Select a customer for due payments",
        });
      }
    });
  });

export type CartSchemaType = z.infer<typeof cartSchema>;
export type PaymentSchemaType = z.infer<typeof paymentSchema>;
// 1. Define what a single cart item should look like when sent to the DB
const cartItemPayloadSchema = z.object({
  variantId: z.number().int().positive("Variant ID is required"),
  // Quantity in the SELECTED sell unit (2 = two boxes; 0.5 = half a kg on a
  // sold-by-weight variant). Fractional amounts are legal up to 3 decimals —
  // scale scans and the weight quantity input only produce them for
  // sold-by-weight lines, and the server re-enforces the per-variant rule
  // (identity lines must be whole UNLESS the variant is sold by weight).
  quantity: z
    .number()
    .positive("Quantity must be at least 1")
    .refine(
      // Round-trip compare — a plain `Math.round(v*1000) === v*1000` falsely
      // rejects legal decimals like 1.005 (float representation).
      (v) => Math.round(v * 1000) / 1000 === v,
      "Quantity supports up to 3 decimals.",
    ),
  // Advisory per-selected-unit price — the server re-resolves trusted prices.
  salespersonUserId: z.number().int().positive().optional(),
  unitPrice: z.number().nonnegative("Unit price cannot be negative"),
  discount: z
    .object({
      type: z.enum(["percentage", "fixed"]),
      value: z.number().min(0),
    })
    .nullable(),
  serialNumbers: z.array(z.string().trim().min(1)).optional(),
  // U4 (A2-001): manual FEFO batch selection — the schema used to strip
  // batchId from every cart payload, making manual batch picks unreachable
  // online AND offline (the offline sync replays the same stripped payload).
  // The BE schema already accepts it and policy-gates the choice.
  batchId: z.number().int().positive().nullish(),
  batchScan: z.string().nullish(),
  markdownId: z.number().int().positive().nullish(),
  // Packaging-unit selling: null = base unit line.
  uomConversionId: z.number().int().positive().nullable().optional(),
  // Phase 6: permission-gated price override (unit price in the selected
  // sell unit). The server re-checks the permission and the minimum floors.
  priceOverride: z
    .object({
      unitPrice: z.number().min(0),
      reason: z.string().trim().max(300).optional(),
      clearance: z.boolean().optional(),
    })
    .nullish(),
});

// 2. Define the full Payload schema
export const createSalePayloadSchema = z.object({
  saleDate: z.date(),
  customerId: z.number().nullable(),
  delivery: counterDeliverySchema.extend({
    quotedFee: z.number().min(0).max(99_999_999.99).multipleOf(0.01).optional(),
  }).optional(),
  /** Selected salesperson for items without their own assignment. */
  salespersonUserId: z.number().nullable().optional(),
  commissionSplit: z.array(z.object({ userId: z.number().int().positive(), shareBps: z.number().int().min(1).max(10000) })).optional(),
  payments: z.array(paymentSchema).min(1, "Select a payment method"),
  discount: z
    .object({
      type: z.enum(["percentage", "fixed"]),
      value: z.number().min(0),
    })
    .nullable(),
  vatPercent: z.number().nullable(),
  couponCode: z.string().trim().max(60).optional(),

  // P3 Phase 1 (F1): named sale-level charges (server re-validates).
  charges: z.array(saleChargeSchema).max(20).optional(),

  // Client-generated key making checkout retries idempotent (see useCartStore).
  idempotencyKey: z.string().min(8).max(120).optional(),

  // Mandatory when a line lands below its minimum floor and the cashier holds
  // pricing.below_minimum_override (Phase 6).
  belowMinimumReason: z.string().trim().max(300).optional(),
  pricingApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  discountApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  creditApprovalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
  discountApprovalReason: z.string().trim().min(1).max(300).optional(),
  reviewedTotal: z.number().min(0).multipleOf(0.01).optional(),

  // ✅ Add the items array here!
  items: z.array(cartItemPayloadSchema).min(1, "Cart cannot be empty"),
});

// 3. Export the TypeScript type for your payload
export type CreateSalePayload = z.infer<typeof createSalePayloadSchema>;
