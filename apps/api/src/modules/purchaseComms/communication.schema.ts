import { z } from "zod";

/**
 * Validation for the purchase order communication endpoints (Phase P2+).
 * The recipient is NEVER accepted from the client — the backend resolves
 * it from the supplier record; only the message text and the recipient
 * choice (which stored number) travel over the wire.
 */

export const prepareWhatsAppSchema = z.object({
  /** The message the user reviewed/edited and is about to send. */
  message: z.string().trim().min(1, "Message is required.").max(4000),
  /** true = use the supplier's dedicated WhatsApp number, false = default. */
  useWhatsAppNumber: z.boolean().optional(),
});
export type PrepareWhatsAppInput = z.infer<typeof prepareWhatsAppSchema>;

export const communicationStatusSchema = z.object({
  status: z.literal("opened"),
});

export const communicationsListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** POST .../communications/email (Phase P3). The recipient IS the user's
 * input here (emails are editable — suppliers may hand over another
 * address), so the format is validated strictly. */
export const sendPurchaseEmailSchema = z.object({
  to: z.string().trim().min(1, "Email address is required.").email().max(255),
  subject: z.string().trim().min(1, "Subject is required.").max(200),
  message: z.string().trim().min(1, "Message is required.").max(10000),
  /** Set after the duplicate-send 409 to resend deliberately. */
  confirmDuplicate: z.boolean().optional(),
});

export const retryPurchaseEmailSchema = z.object({
  /** Set after the duplicate-send 409 to retry deliberately. */
  confirmDuplicate: z.boolean().optional(),
});

// ---- Phase P5: manual supplier response ------------------------------------
// 'awaiting_response' is the default absence of a response and is never a
// history row. Recording a response never touches receiving/stock/payments.

export const supplierResponseSchema = z.object({
  responseStatus: z.enum([
    "accepted",
    "rejected",
    "changes_requested",
    "partially_accepted",
  ]),
  notes: z.string().trim().max(2000).optional(),
  /** The user-entered date/time the supplier actually responded. */
  respondedAt: z.coerce.date().optional(),
});
export type SupplierResponseInput = z.infer<typeof supplierResponseSchema>;

export const supplierResponseListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

// ---- Phase P5 follow-up: the business's default PO message ------------------
// Stored in comm_templates under the `purchase_order` key (Bangla-first
// built-ins live in poTemplates.ts). Save/reset from the compose dialogs,
// gated like the other send actions.

export const poTemplateSchema = z.object({
  channel: z.enum(["whatsapp", "email"]),
  body: z.string().trim().min(1, "Message is required.").max(8000),
});
export type PoTemplateInput = z.infer<typeof poTemplateSchema>;

export const poTemplateChannelParamSchema = z.object({
  channel: z.enum(["whatsapp", "email"]),
});
