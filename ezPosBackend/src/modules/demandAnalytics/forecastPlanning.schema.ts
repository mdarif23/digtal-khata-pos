import { z } from "zod";

export const planningId = z.number().int().positive().max(2_147_483_647);
const date = z.iso.date().refine((value) => value >= "2000-01-01" && value <= "2099-12-31");
const units = z.number().min(0).max(1_000_000);
const text = z.string().trim().min(3).max(180);
const dates = { start: date, end: date, reason: text };
export const adjustmentSchema = z.discriminatedUnion("kind", [
  z.object({
    ...dates, kind: z.literal("event"), name: z.string().trim().min(2).max(80), value: z.number().min(-100).max(1000),
    annual: z.boolean().default(false), scope: z.enum(["variant", "category", "location"]).default("variant"),
    previousStart: date.optional(), previousEnd: date.optional(),
  }),
  z.object({ ...dates, kind: z.literal("override"), mode: z.enum(["fixed", "percent", "manual"]), value: z.number().min(-1_000_000).max(1_000_000) }),
  z.object({
    ...dates, kind: z.literal("launch"), value: units, safetyUnits: units, minimumUnits: units, initialPurchase: units,
    reviewDays: z.number().int().min(1).max(90),
  }),
]).superRefine((value, ctx) => {
  if (value.end < value.start || Date.parse(value.end) - Date.parse(value.start) > 89 * 86_400_000) {
    ctx.addIssue({ code: "custom", path: ["end"], message: "Choose a range of up to 90 calendar days." });
  }
  if (value.kind === "override" && (value.mode === "percent" && (value.value < -100 || value.value > 1000) ||
    value.mode === "manual" && value.value < 0)) {
    ctx.addIssue({ code: "custom", path: ["value"], message: "Enter a valid adjustment for the selected mode." });
  }
  if (value.kind === "event" && value.annual && [value.start, value.end].some((day) => day.endsWith("-02-29"))) {
    ctx.addIssue({ code: "custom", path: ["start"], message: "Use explicit dates for events with a February 29 endpoint." });
  }
  if (value.kind === "event" && (value.previousStart || value.previousEnd) &&
      (!value.previousStart || !value.previousEnd || value.previousStart > value.previousEnd || value.previousEnd >= value.start ||
        Date.parse(value.previousEnd) - Date.parse(value.previousStart) > 89 * 86_400_000)) {
    ctx.addIssue({ code: "custom", path: ["previousEnd"], message: "Enter both prior event dates, before this event and up to 90 days apart." });
  }
});

export type AdjustmentInput = z.output<typeof adjustmentSchema>;

export const balanceSchema = z.object({
  sourceIds: z.array(planningId).min(1).max(6).refine((ids) => ids.length === new Set(ids).size),
  transitDays: z.number().int().min(0).max(30),
  reviewDays: z.number().int().min(1).max(60),
  sourceSafetyUnits: units,
  destinationSafetyUnits: units,
  transferCost: z.number().min(0).max(1_000_000),
  comparePurchase: z.boolean().optional(),
});

export type BalanceInput = z.output<typeof balanceSchema>;
