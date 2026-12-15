import { z } from "zod";
import { actionStatuses, recommendationTypes } from "./inventoryHealth.actionRules.js";
import { healthId, healthScopeQuery } from "./inventoryHealth.validation.js";

export const actionQuery = healthScopeQuery.extend({
  type: z.enum(recommendationTypes).optional(),
  status: z.enum(["active", "all", ...actionStatuses]).default("active"),
  page: healthId.default(1),
  limit: healthId.refine((n) => n <= 100).default(25),
});

const source = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number).pipe(z.number().int().max(2147483647));
export const recommendationKey = z.string().max(100).transform((key) => key.split(":")).pipe(
  z.tuple([healthId, healthId, z.enum(recommendationTypes), source]),
).refine(([, , type, sourceId]) => type === "supplier_return" ? sourceId > 0 : sourceId === 0)
  .transform(([locationId, variantId, type, sourceId]) => ({ locationId, variantId, type, sourceId }));

export const historyQuery = z.object({ before: healthId.optional() });

export const changeActionSchema = z.object({
  revision: z.number().int().min(0).max(2147483646),
  status: z.enum(actionStatuses),
  note: z.string().trim().min(1).max(1000).optional(),
  assigneeUserId: z.number().int().positive().max(2147483647).nullable().optional(),
  snoozedUntil: z.iso.datetime({ offset: true }).transform((date) => new Date(date)).optional(),
}).strict().superRefine((input, ctx) => {
  if ((input.status === "dismissed" || input.status === "completed") && !input.note) {
    ctx.addIssue({ code: "custom", message: "Enter a reason or resolution note.", path: ["note"] });
  }
  if ((input.status === "snoozed") !== (input.snoozedUntil !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Set an end date when snoozing a recommendation.", path: ["snoozedUntil"] });
  }
});

export const clearanceInput = z.object({
  variantId: z.number().int().positive().max(2147483647),
  locationId: z.number().int().positive().max(2147483647),
  quantity: z.number().gt(0).max(1_000_000).refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6,
    "Quantity supports up to three decimal places."),
  adjustment: z.discriminatedUnion("type", [
    z.object({ type: z.literal("price"), value: z.number().min(0).max(9_999_999_999.99) }),
    z.object({ type: z.literal("fixed"), value: z.number().min(0).max(9_999_999_999.99) }),
    z.object({ type: z.literal("percentage"), value: z.number().min(0).max(100) }),
  ]),
  manualVatPercent: z.number().min(0).max(100).optional(),
  sellingCosts: z.object({
    fixedTotal: z.number().min(0).max(9_999_999_999.99),
    feePercent: z.number().min(0).max(99.99).multipleOf(0.01),
  }).strict().optional(),
}).strict();

export type ActionQuery = z.infer<typeof actionQuery>;
export type ChangeActionInput = z.infer<typeof changeActionSchema>;
export type ClearanceInput = z.infer<typeof clearanceInput>;
