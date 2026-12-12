import { z } from "zod";
import { movementClasses } from "./inventoryHealth.calculations.js";
import { defaultAgeBreaks } from "./inventoryHealth.insightCalculations.js";

const days = z.number().int().min(1).max(730);
const thresholdFields = z.object({
  slowDays: days,
  atRiskDays: days,
  deadDays: days,
  newDays: days,
  neverSoldDays: days,
  lookbackDays: z.number().int().min(7).max(365),
}).strict();

export const settingsPatch = thresholdFields.partial().refine(
  (value) => Object.keys(value).length > 0,
  "Provide at least one setting.",
);
export type SettingsPatch = z.infer<typeof settingsPatch>;
export const settingsSchema = thresholdFields.refine(
  (value) => value.slowDays < value.atRiskDays && value.atRiskDays < value.deadDays &&
    value.newDays <= value.neverSoldDays,
  "Thresholds must satisfy slow < at risk < dead and new ≤ never sold.",
);
export type HealthSettings = z.infer<typeof settingsSchema>;

export const defaultSettings: HealthSettings = {
  slowDays: 30,
  atRiskDays: 60,
  deadDays: 90,
  newDays: 30,
  neverSoldDays: 90,
  lookbackDays: 30,
};

export const healthId = z.string().regex(/^[1-9]\d*$/).transform(Number)
  .pipe(z.number().int().positive().max(2147483647));
export const healthScopeQuery = z.object({ locationId: z.union([z.literal("all"), healthId]).optional() });

export const stockFilters = healthScopeQuery.extend({
  search: z.string().trim().max(100).optional(),
  classification: z.enum(movementClasses).optional(),
  categoryId: healthId.optional(),
  brandId: healthId.optional(),
  risk: z.enum(["reserved", "expired", "data_quality"]).optional(),
  sort: z.enum(["name", "available", "lastSale", "cost"]).default("name"),
  direction: z.enum(["asc", "desc"]).default("asc"),
});

export const stockListQuery = stockFilters.extend({
  page: healthId.default(1),
  limit: healthId.refine((limit) => limit <= 100, "Page size cannot exceed 100.").default(25),
});

export type StockFilters = z.infer<typeof stockFilters>;

const queryInt = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));

export const insightQuery = healthScopeQuery.extend({
  view: z.enum(["aging", "overstock", "expiry", "abc", "score", "efficiency"]),
  categoryId: healthId.optional(),
  ageBreaks: z.string().max(50).regex(/^\d+(,\d+){0,7}$/).transform((input) => input.split(",").map(Number))
    .refine((breaks) => breaks.every((end, index) => end > (breaks[index - 1] ?? 0) && end <= 3650),
      "Age bands must be strictly increasing days from 1 to 3650.").default(defaultAgeBreaks),
  coverageDays: queryInt(1, 365).default(30),
  urgencyWeight: queryInt(0, 100).default(30),
  expiryDays: queryInt(7, 60).refine((days) => [7, 15, 30, 60].includes(days)).default(30),
  periodDays: queryInt(7, 365).default(30),
  abcBasis: z.enum(["revenue", "gross_profit", "cogs"]).default("revenue"),
  abcLevel: z.enum(["variant", "product"]).default("variant"),
  abcA: queryInt(1, 98).default(80),
  abcB: queryInt(2, 99).default(95),
  annualTurns: queryInt(1, 100).optional(),
  page: healthId.default(1),
  limit: queryInt(1, 100).default(25),
}).refine((input) => input.abcA < input.abcB, "The class A cutoff must be below the class B cutoff.");

export type InsightFilters = z.infer<typeof insightQuery>;
