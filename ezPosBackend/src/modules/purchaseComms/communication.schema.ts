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
});
