import { z } from "zod";
import { paymentSchema, saleRequestV1, saleLineV1 } from "@ezpos/contracts";

export { PAYMENT_ROW_METHODS, paymentSchema } from "@ezpos/contracts";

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

// Keep Date objects and the existing form rules until JSON serialization.
// The API applies its own stricter policy and normalizes delivery phones.
const checkoutLine = z.object({
  ...saleLineV1.shape,
  discount: cartSchema.shape.discount,
  batchScan: z.string().nullish(),
});

export const createSalePayloadSchema = saleRequestV1.extend({
  saleDate: z.date(),
  delivery: counterDeliverySchema.extend({
    quotedFee: saleRequestV1.shape.delivery.unwrap().shape.quotedFee,
  }).optional(),
  salespersonUserId: cartSchema.shape.salespersonUserId,
  commissionSplit: z.array(saleRequestV1.shape.commissionSplit.unwrap().element).optional(),
  discount: cartSchema.shape.discount,
  couponCode: cartSchema.shape.couponCode,
  charges: cartSchema.shape.charges,
  idempotencyKey: z.string().min(8).max(120).optional(),
  discountApprovalReason: z.string().trim().min(1).max(300).optional(),
  items: z.array(checkoutLine).min(1, "Cart cannot be empty"),
});

export type CreateSalePayload = z.infer<typeof createSalePayloadSchema>;
