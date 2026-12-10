import { z } from "zod";

export const planningBatchLimit = 12;
const id = z.number().int().positive().max(2_147_483_647);
const period = z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(60), z.literal(90)]);
const money = z.number().min(0).max(99_999_999.99).multipleOf(0.01);
const options = z.object({
  window: period.default(30), horizon: period.default(60), budget: money.nullable().default(null),
  deliveryDeadline: z.iso.date().nullable().default(null),
  requireAvailable: z.boolean().default(false),
  priority: z.enum(["balanced", "cost", "reliability"]).default("balanced"),
  safetyUnits: z.number().min(0).max(999_999_999).multipleOf(0.001).optional(),
});

export const comparisonInput = options.extend({
  variantIds: z.array(id).min(1).max(planningBatchLimit)
    .refine((ids) => new Set(ids).size === ids.length, "Select each variant once."),
});

export const draftInput = options.extend({
  lines: z.array(z.object({
    variantId: id, supplierId: id,
    quantity: z.number().positive().max(999_999_999.999).multipleOf(0.001).optional(),
    unitPrice: money.optional(), freight: money.optional(),
  })).min(1).max(planningBatchLimit)
    .refine((lines) => new Set(lines.map(({ variantId }) => variantId)).size === lines.length, "Select each variant once."),
});

export const approvalInput = z.object({ draftToken: z.string().min(1).max(12000), approve: z.literal(true) });
export type ComparisonInput = z.output<typeof comparisonInput>;
export type DraftInput = z.output<typeof draftInput>;
