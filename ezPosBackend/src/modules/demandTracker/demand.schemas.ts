import { z } from "zod";

/**
 * Zod contracts for the Product Demand Tracker (migration 0099). Conventions
 * follow warranty.schemas.ts: coerced numeric query params, exported const
 * enum arrays, money as JSON numbers.
 *
 * Phase 1 wires createRequest + list + suggest + status transitions. The
 * remaining request bodies (merge, link-product, create-product,
 * create-purchase-order, settings) are declared here so later phases keep
 * the same contracts; unused exports are consumed by their phase.
 */

// ---------------------------------------------------------------------------
// Shared enums
// ---------------------------------------------------------------------------

/** Workflow status — transitions validated in demandWorkflow.service.ts. */
export const DEMAND_STATUSES = [
  "new",
  "under_review",
  "approved",
  "ordered",
  "partially_received",
  "available",
  "rejected",
  "dismissed",
] as const;
export type DemandStatus = (typeof DEMAND_STATUSES)[number];

/** Computed at read time from product_demand_settings — never stored. */
export const DEMAND_LEVELS = ["new", "potential", "high", "very_high"] as const;
export type DemandLevel = (typeof DEMAND_LEVELS)[number];

export const AVAILABILITY_CLASSES = [
  "catalog_missing",
  "out_of_stock_here",
  "unavailable_here",
  "inactive",
  "in_stock_here",
] as const;
export type AvailabilityClass = (typeof AVAILABILITY_CLASSES)[number];

export const INTEREST_STATUSES = [
  "none",
  "interested",
  "wants_notification",
  "no_longer_interested",
] as const;
export type InterestStatus = (typeof INTEREST_STATUSES)[number];

export const DEMAND_SOURCES = ["pos_quick", "dashboard"] as const;

const optionalIdSchema = z.coerce.number().int().positive().optional();

// ---------------------------------------------------------------------------
// Record a customer request (POST /api/product-demands/requests)
// ---------------------------------------------------------------------------

export const createDemandRequestSchema = z.object({
  /** The only required field — a request is savable in seconds. */
  name: z.string().trim().min(1).max(100),
  quantity: z.coerce.number().int().min(1).max(9999).default(1),
  categoryId: optionalIdSchema.nullable(),
  brandId: optionalIdSchema.nullable(),
  modelSpec: z.string().trim().max(120).optional(),
  customerId: optionalIdSchema.nullable(),
  /** Typed contact fields for anonymous requesters (no customer record). */
  customerName: z.string().trim().max(120).optional(),
  contactPhone: z.string().trim().max(20).optional(),
  contactEmail: z.string().trim().max(255).optional(),
  estimatedBudget: z.coerce.number().min(0).max(99999999).optional(),
  notes: z.string().trim().max(300).optional(),
  interestStatus: z.enum(INTEREST_STATUSES).default("none"),
  /** Duplicate-submission guard: same (business, token) replay returns the
   *  original request instead of recording a second one. */
  clientToken: z.string().uuid().optional(),
  source: z.enum(DEMAND_SOURCES).default("pos_quick"),
});
export type CreateDemandRequest = z.infer<typeof createDemandRequestSchema>;

// ---------------------------------------------------------------------------
// List demands (GET /api/product-demands) — server-side pagination
// ---------------------------------------------------------------------------

export const demandListQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.union([z.enum(DEMAND_STATUSES), z.literal("all")]).default("all"),
  categoryId: optionalIdSchema,
  brandId: optionalIdSchema,
  /** Computed at read time from product_demand_settings thresholds. */
  level: z.union([z.enum(DEMAND_LEVELS), z.literal("all")]).default("all"),
  availability: z
    .union([z.enum(AVAILABILITY_CLASSES), z.literal("all")])
    .default("all"),
  /** Window over last_requested_at (inclusive day bounds, ISO dates). */
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sortBy: z
    .enum(["last_requested", "request_count", "quantity"])
    .default("last_requested"),
});
export type DemandListQuery = z.infer<typeof demandListQuerySchema>;

// ---------------------------------------------------------------------------
// Autocomplete of previously requested names (GET /api/product-demands/suggest)
// ---------------------------------------------------------------------------

export const demandSuggestQuerySchema = z.object({
  q: z.string().trim().min(2).max(100),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});
export type DemandSuggestQuery = z.infer<typeof demandSuggestQuerySchema>;

// ---------------------------------------------------------------------------
// Status transition (PATCH /api/product-demands/:id/status)
// ---------------------------------------------------------------------------

export const demandStatusPatchSchema = z.object({
  status: z.enum(DEMAND_STATUSES),
  reason: z.string().trim().max(300).optional(),
});
export type DemandStatusPatch = z.infer<typeof demandStatusPatchSchema>;

// ---------------------------------------------------------------------------
// Later-phase contracts (declared now so endpoints never change shape)
// ---------------------------------------------------------------------------

export const demandMergeSchema = z.object({
  targetDemandId: z.coerce.number().int().positive(),
  reason: z.string().trim().max(300).optional(),
});

export const demandLinkProductSchema = z.object({
  productId: z.coerce.number().int().positive(),
  variantId: z.coerce.number().int().positive().optional(),
});

export const demandCreateProductSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  categoryId: optionalIdSchema.nullable(),
  brandId: optionalIdSchema.nullable(),
  unitId: z.coerce.number().int().positive(),
  modelSpec: z.string().trim().max(120).optional(),
  sellingPrice: z.coerce.number().min(0).optional(),
});

export const demandCreatePurchaseOrderSchema = z.object({
  variantId: z.coerce.number().int().positive(),
  supplierId: optionalIdSchema.nullable(),
  quantity: z.coerce.number().int().min(1).max(999999),
  purchasePrice: z.coerce.number().min(0),
  notes: z.string().trim().max(300).optional(),
});

export const demandRequestPatchSchema = z.object({
  interestStatus: z.enum(INTEREST_STATUSES),
  contactPhone: z.string().trim().max(20).optional(),
  contactEmail: z.string().trim().max(255).optional(),
});
export type DemandRequestPatch = z.infer<typeof demandRequestPatchSchema>;

export const demandNotifySchema = z.object({
  channel: z.enum(["sms", "whatsapp", "email"]),
});
export type DemandNotifyInput = z.infer<typeof demandNotifySchema>;

export const demandAnalyticsQuerySchema = z.object({
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  granularity: z.enum(["week", "month"]).default("week"),
});
export type DemandAnalyticsQuery = z.infer<typeof demandAnalyticsQuerySchema>;

export const demandSettingsPatchSchema = z
  .object({
    potentialThreshold: z.coerce.number().int().min(1),
    highThreshold: z.coerce.number().int().min(1),
    veryHighThreshold: z.coerce.number().int().min(1),
    ownerNotificationsEnabled: z.boolean(),
    staleReviewDays: z.coerce.number().int().min(0).max(365),
  })
  .refine(
    (s) =>
      s.potentialThreshold < s.highThreshold &&
      s.highThreshold < s.veryHighThreshold,
    {
      message:
        "Thresholds must ascend: potential < high < very high requests.",
    },
  );
export type DemandSettingsPatch = z.infer<typeof demandSettingsPatchSchema>;
