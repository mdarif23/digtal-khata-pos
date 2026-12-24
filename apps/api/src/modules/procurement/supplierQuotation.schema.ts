import { z } from "zod";

export const id = z.number().int().positive().max(2147483647);
export const pathId = z.string().regex(/^\d+$/).transform(Number).pipe(id);
const quantity = z.number().min(0.001).max(999999999.999)
  .refine((n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.001, "Use up to three quantity decimal places.");
const money = z.number().min(0).max(99999999.99)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001, "Use up to two monetary decimal places.");
const shortNote = z.string().trim().min(1).max(300).nullable().default(null);
export const requestInput = z.strictObject({
  title: z.string().trim().min(1).max(120),
  notes: shortNote,
  items: z.array(z.strictObject({ variantId: id, quantity })).min(1).max(20),
  supplierIds: z.array(id).min(1).max(10),
}).refine(({ items, supplierIds }) => new Set(items.map((item) => item.variantId)).size === items.length &&
  new Set(supplierIds).size === supplierIds.length, "Add each variant and supplier once.");

const tier = z.strictObject({ minimumQuantity: quantity, unitPrice: money });
export const revisionInput = z.strictObject({
  version: z.number().int().min(0).max(2147483646),
  reference: z.string().trim().min(1).max(120),
  quotedOn: z.iso.date(),
  validThrough: z.iso.date(),
  expectedDeliveryDate: z.iso.date().nullable().default(null),
  paymentTerms: shortNote,
  documentUrl: z.url({ protocol: /^https$/ }).max(1500).nullable().default(null),
  notes: shortNote,
  orderDiscount: money.default(0),
  orderTax: money.default(0),
  recoverableOrderTax: money.default(0),
  shipping: money.default(0),
  items: z.array(z.strictObject({
    variantId: id,
    quantity,
    uomConversionId: id.nullable().default(null),
    unitPrice: money,
    discount: money.default(0),
    tax: money.default(0),
    recoverableTax: money.default(0),
    tiers: z.array(tier).max(20).default([]),
  }).refine(({ tax, recoverableTax, tiers }) => recoverableTax <= tax &&
    new Set(tiers.map((row) => row.minimumQuantity)).size === tiers.length,
  "Check recoverable tax and use distinct quantity thresholds.")).min(1).max(20),
}).refine(({ quotedOn, validThrough, expectedDeliveryDate, recoverableOrderTax, orderTax, items }) =>
  quotedOn <= validThrough && (!expectedDeliveryDate || expectedDeliveryDate >= quotedOn) &&
  recoverableOrderTax <= orderTax && new Set(items.map((item) => item.variantId)).size === items.length,
"Check the quotation dates, tax and variant lines.");

export const decisionInput = z.strictObject({
  version: id,
  decision: z.enum(["under_review", "accepted", "rejected"]),
});
export const versionInput = z.strictObject({ version: id });
export const approveInput = versionInput.extend({ approve: z.literal(true) });
export const communicationInput = z.strictObject({
  channel: z.enum(["email", "whatsapp"]),
  resend: z.boolean().default(false),
});
