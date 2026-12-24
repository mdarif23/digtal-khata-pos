import { z } from "zod";
import { BadRequestError } from "../../utils/handleError.js";

const money = z.number().min(0).max(1000000).multipleOf(0.01);
export const websiteRules = z
  .object({
    returnOrigin: z
      .string()
      .url()
      .max(255)
      .refine((value) => {
        try {
          const url = new URL(value);
          return url.protocol === "https:" && url.origin === value;
        } catch {
          return false;
        }
      }, "Use an HTTPS website origin without a path.")
      .nullable(),
    zones: z
      .array(
        z
          .object({
            area: z.string().trim().min(1).max(100),
            fee: money,
            freeFrom: money.nullable(),
            days: z.number().int().min(1).max(90),
          })
          .strict(),
      )
      .max(50)
      .refine(
        (zones) => new Set(zones.map((z) => z.area.normalize().toLowerCase())).size === zones.length,
      )
      .optional(),
    branches: z.array(z.number().int().positive().max(2147483647)).max(7),
    deliveryFee: money,
    freeFrom: money.nullable(),
    taxPercent: z.number().min(0).max(100).multipleOf(0.01),
    promotion: z
      .object({
        code: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z0-9_-]{3,32}$/),
        percent: z.number().int().min(1).max(99),
        until: z.string().datetime(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type WebsiteRules = z.infer<typeof websiteRules>;

// Calculate per-line discounts and tax in poisha. The sale, quote and refund
// allocator consume the same rounded line amounts.
export function websitePrices(
  rules: WebsiteRules,
  lines: { quantity: number; unitPrice: number }[],
  code?: string,
  area?: string | null,
) {
  const zone = rules.zones?.find(
    (z) => z.area.normalize().toLowerCase() === area?.trim().normalize().toLowerCase(),
  );
  if (!zone && (area || rules.zones?.length))
    throw new BadRequestError("Choose a supported shippingArea from /shipping-options.");
  const freeFrom = zone ? zone.freeFrom : rules.freeFrom;
  const offer = rules.promotion;
  if (code && (!offer || offer.code !== code || Date.parse(offer.until) <= Date.now()))
    throw new BadRequestError("The promotion is invalid or expired.");
  const discount = code && offer ? offer.percent : 0;
  let net = 0,
    tax = 0;
  const priced = lines.map((line) => {
    const gross = Math.round(line.unitPrice * 100) * line.quantity;
    const value = gross - Math.round((gross * discount) / 100);
    const vat = Math.round((value * Math.round(rules.taxPercent * 100)) / 10000);
    net += value;
    tax += vat;
    return { subtotal: gross / 100, net: value / 100, vat: vat / 100 };
  });
  const fee =
    freeFrom !== null && net >= Math.round(freeFrom * 100)
      ? 0
      : Math.round((zone?.fee ?? rules.deliveryFee) * 100);
  if (net <= 0 || !Number.isSafeInteger(net + fee + tax) || net + fee + tax > 9999999999)
    throw new BadRequestError("Check the order amount.");
  return { zone, lines: priced, vat: tax / 100, deliveryFee: fee / 100, total: (net + tax + fee) / 100 };
}
