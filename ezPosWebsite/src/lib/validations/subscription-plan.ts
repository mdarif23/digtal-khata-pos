import { z } from "zod";

/**
 * Validates the public plan catalog returned by
 * GET ${API_BASE_URL}/api/subscription-plans (see
 * ezPosBackend/src/modules/subscriptionPlans/).
 * Mirrors the backend's selected fields — anything unexpected is rejected so
 * malformed data never reaches the pricing UI.
 */

const planLimitsSchema = z.object({
  maxConnectedStores: z.number().int().nonnegative().optional(),
  maxStorefronts: z.number().int().nonnegative().optional(),
  maxCustomDomains: z.number().int().nonnegative().optional(),
  maxWebhookEndpoints: z.number().int().nonnegative().optional(),
  maxUsers: z.number().int().positive().optional(),
  maxLocations: z.number().int().positive().optional(),
  maxTerminals: z.number().int().positive().optional(),
  maxProductImages: z.number().int().positive().max(1000000).optional(),
  maxVariantImages: z.number().int().positive().max(1000000).optional(),
  maxMediaFileMb: z.number().int().positive().max(1000000).optional(),
  maxMediaBatch: z.number().int().positive().max(1000000).optional(),
  maxMediaStorageMb: z.number().int().positive().max(1000000).optional(),
  maxProducts: z.number().int().positive().optional(),
});

export const subscriptionPlanSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  slug: z.string().min(1),
  interval: z.enum(["monthly", "yearly"]),
  price: z.number().nonnegative(),
  currency: z.string().regex(/^[a-z]{3}$/i),
  description: z.string().nullish(),
  supportLevel: z.string().nullish(),
  isPopular: z.boolean().optional(),
  isActive: z.boolean().optional(),
  signupTrialDays: z.number().int().positive().nullish(),
  onlinePayment: z.boolean().optional(),
  checkoutMode: z.enum(["sandbox", "live", "disabled"]).optional(),
  features: z.record(z.string(), z.boolean()).nullish(),
  limits: planLimitsSchema.nullish().transform((value) => value ?? null),
});

export const subscriptionPlansArraySchema = z
  .array(subscriptionPlanSchema)
  .transform((rows) => rows.filter((p) => p.isActive !== false));

export type PlanInterval = z.infer<typeof subscriptionPlanSchema>["interval"];

export type SubscriptionPlan = z.infer<typeof subscriptionPlanSchema>;
