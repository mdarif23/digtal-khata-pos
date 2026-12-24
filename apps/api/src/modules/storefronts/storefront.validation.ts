import { z } from "zod";

/** Request validation for the hosted-storefront portal module. */

export const createStorefrontSchema = z.object({
  name: z.string().trim().min(2, "Enter a store name").max(100),
  themeId: z.string().trim().min(1).max(50),
  subdomain: z
    .string()
    .trim()
    .toLowerCase()
    .min(3)
    .max(63)
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/,
      "Use only lowercase letters, numbers and hyphens.",
    )
    .optional(),
});

const seoSchema = z
  .object({
    title: z.string().trim().max(200).optional(),
    description: z.string().trim().max(300).optional(),
    ogImageMediaId: z.number().int().positive().optional(),
  })
  .nullable();

const contactSchema = z
  .object({
    phone: z.string().trim().max(20).optional(),
    email: z.string().trim().email().max(255).optional(),
    address: z.string().trim().max(500).optional(),
    social: z
      .object({
        facebook: z.string().trim().max(200).optional(),
        instagram: z.string().trim().max(200).optional(),
        whatsapp: z.string().trim().max(200).optional(),
      })
      .optional(),
  })
  .nullable();

export const updateStorefrontSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    themeId: z.string().trim().min(1).max(50).optional(),
    seo: seoSchema.optional(),
    contact: contactSchema.optional(),
    serialSalesEnabled:z.boolean().optional(),
    storePickupEnabled: z.boolean().optional(),
    analyticsEnabled: z.boolean().optional(),
    searchIndexingEnabled: z.boolean().optional(),
    refundDeliveryOnFullReturn: z.boolean().optional(),
    shopperAccountsEnabled: z.boolean().optional(),
  })
  .strict();

/** draftConfig is validated against the theme schema in the service. */
export const updateDraftConfigSchema = z.object({
  draftConfig: z.unknown(),
});

export const changeSubdomainSchema = z.object({
  subdomain: z
    .string()
    .trim()
    .toLowerCase()
    .min(3)
    .max(63)
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/,
      "Use only lowercase letters, numbers and hyphens.",
    ),
});

export const addDomainSchema = z.object({
  domain: z.string().trim().min(4).max(253),
});

// ---------------------------------------------------------------------------
// Content pages
// ---------------------------------------------------------------------------

export const pageSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(100)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "Slug may contain lowercase letters, numbers and hyphens.",
  );

const pageText = (max: number) => z.string().trim().min(1).max(max);

export const pageBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), text: pageText(120), level: z.number().int().min(1).max(4).default(2) }),
  z.object({ type: z.literal("paragraph"), text: pageText(2000) }),
  z.object({ type: z.literal("image"), url: pageText(500), alt: z.string().trim().max(200).optional() }),
  z.object({
    type: z.literal("faq"),
    items: z
      .array(z.object({ question: pageText(200), answer: pageText(1000) }))
      .min(1)
      .max(20),
  }),
  z.object({ type: z.literal("contact") }),
]);

export const createPageSchema = z.object({
  slug: pageSlugSchema,
  title: z.string().trim().min(1).max(200),
  blocks: z.array(pageBlockSchema).max(100).default([]),
  seoTitle: z.string().trim().max(200).optional(),
  seoDescription: z.string().trim().max(300).optional(),
  isPublished: z.boolean().default(true),
});

export const updatePageSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    blocks: z.array(pageBlockSchema).max(100).optional(),
    seoTitle: z.string().trim().max(200).nullable().optional(),
    seoDescription: z.string().trim().max(300).nullable().optional(),
    isPublished: z.boolean().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Product visibility
// ---------------------------------------------------------------------------

export const upsertVisibilitySchema = z.object({
  merchandising:z.object({
    description:z.string().trim().max(5000).optional(),collection:z.string().trim().max(80).optional(),
    related:z.array(z.number().int().positive()).max(12).optional(),hideSoldOut:z.boolean().optional(),
    start:z.string().datetime().nullable().optional(),end:z.string().datetime().nullable().optional()
  }).refine(m=>!m.start||!m.end||Date.parse(m.start)<Date.parse(m.end),"End must follow start").optional(),
  published: z.boolean().optional(),
  featured: z.boolean().optional(),
  seoTitle: z.string().trim().max(200).nullable().optional(),
  seoDescription: z.string().trim().max(300).nullable().optional(),
  websiteImageUrls: z.array(pageText(500)).max(10).optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});

// ---------------------------------------------------------------------------
// Delivery zones
// ---------------------------------------------------------------------------

export const createZoneSchema = z.object({
 branchId:z.number().int().positive().nullable().optional(),
 remoteFee:z.number().nonnegative().max(1000000).optional(),
  name: z.string().trim().min(1).max(100),
  areas: z.array(z.string().trim().min(1).max(100)).min(1).max(50),
  rate: z.number().min(0).max(1_000_000),
  freeThreshold: z.number().min(0).max(1_000_000).optional(),
  estimatedDaysMin: z.number().int().min(0).max(60).optional(),
  estimatedDaysMax: z.number().int().min(0).max(60).optional(),
});

export const updateZoneSchema = createZoneSchema
  .partial()
  .extend({ isActive: z.boolean().optional() })
  .strict();

// ---------------------------------------------------------------------------
// Payment methods (config only — capture lands in the payments stage)
// ---------------------------------------------------------------------------

export const paymentMethodEnum = z.enum(["cod", "sslcommerz"]);

export const updatePaymentMethodsSchema = z.object({
  methods: z
    .array(
      z.object({
        method: paymentMethodEnum,
        confirmation: z.enum(["automatic","manual","threshold"]).optional(),
        confirmMinutes: z.number().int().min(5).max(1440).optional(),
        confirmThreshold: z.number().positive().max(10000000).optional(),
        pickupHours: z.string().trim().max(160).optional(),
        pickupInstructions: z.string().trim().max(500).optional(),
        preparationMinutes: z.number().int().min(0).max(1440).optional(),
        holdHours: z.number().int().min(1).max(168).optional(),
        readyHours: z.number().int().min(1).max(168).optional(),
        serviceChannels:z.array(z.enum(["sms","email","whatsapp"])).max(3).optional(),
        serviceLanguage:z.enum(["bn","en"]).optional(),
        pickupBranches:z.array(z.object({id:z.number().int().positive(),open:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),cutoff:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),capacity:z.number().int().min(1).max(10000)}).refine(b=>b.open<b.cutoff,"Opening time must precede cutoff")).max(100).refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length,"Duplicate pickup branch").optional(),
        cashAtPickup: z.boolean().optional(),
        enabled: z.boolean(),
        label: z.string().trim().max(100).optional(),
      }).refine(v => v.confirmation !== "threshold" || !!v.confirmThreshold,"Set the order value for manual confirmation."),
    )
    .min(1).max(2).refine(rows => new Set(rows.map(r => r.method)).size === rows.length, "Duplicate payment method"),
});

// ---------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------

export const presignMediaSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  contentType: z.string().trim().min(3).max(100),
  sizeBytes: z.number().int().min(1),
});

export const registerMediaSchema = z.object({
  objectKey: z.string().trim().min(10).max(300),
  fileName: z.string().trim().min(1).max(255),
  contentType: z.string().trim().min(3).max(100),
  bytes: z.number().int().min(1),
  width: z.number().int().min(1).max(20000).optional(),
  height: z.number().int().min(1).max(20000).optional(),
});
