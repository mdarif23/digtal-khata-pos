import { acceptedSchema } from "./acceptedSale.js";
import { z } from "zod";
import { sha256OfJson } from "../utils/canonicalJson.js";
import { createSalePayloadSchema } from "../modules/sales/schemas/sales.schema.js";

const id = z.number().int().positive();
const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const common = {
  version: z.literal(1), eventId: uuid, entityId: uuid, businessId: id, locationId: id,
  agentId: id, generation: id, counterId: id.nullable(), shiftId: id.nullable(),
  userId: id.nullable(), businessDate: z.iso.date(), recordedAt: z.iso.datetime(),
  sequence: id, reference: z.string().min(1).max(120), intent: z.enum(["create","lookup"]),
  digest: hash,
};
const customer = z.strictObject({
  name: z.string().min(1).max(255), phone: z.string().max(20).nullable(),
  email: z.string().max(255).nullable(), address: z.string().nullable(),
});
const sale = z.strictObject({
  accepted:acceptedSchema.optional(), customerUuid: uuid.nullable(), total: z.number().nonnegative(), sale: z.record(z.string(),z.unknown()),
});
export const eventSchema = z.discriminatedUnion("kind", [
  z.strictObject({...common, kind: z.literal("customer"), dependencies: z.array(uuid).max(0), payload: customer}),
  z.strictObject({...common, kind: z.literal("sale"), dependencies: z.array(uuid).max(1), payload: sale}),
]);
export type StoreEvent = z.infer<typeof eventSchema>;
export const receiptSchema = z.strictObject({
  eventId: uuid, entityId: uuid, digest: hash, kind: z.enum(["customer","sale"]),
  factsDigest:hash.optional(), remoteId: id, invoiceNumber: z.string().min(1).nullable(), reference: z.string().min(1),
});
export type Receipt = z.infer<typeof receiptSchema>;
export const errorSchema = z.strictObject({
  eventId: uuid, digest: hash, error: z.string().min(1).max(300), retry: z.boolean(),
});
export type Rejection = z.infer<typeof errorSchema>;
export function signEvent<T extends object>(body: T) {
  // Convert Dates before hashing. This matches the JSONB and HTTP representation.
  const value = JSON.parse(JSON.stringify(body)) as T;
  return { ...value, digest: sha256OfJson(value) };
}
export function validateEvent(input: unknown): StoreEvent {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error("Check event " + (issue.path.join(".") || "fields") + " (" + issue.code + "). Expected version 1.");
  }
  const event = parsed.data;
  const {digest,...body} = event;
  if (sha256OfJson(body) !== digest) throw new Error("Event content changed. Compare with the original local record.");
  if (event.kind === "sale") {
    const accepted=event.payload.accepted;
    if (accepted && (event.intent!=="create" || accepted.digest!==sha256OfJson(accepted.facts) ||
        accepted.facts.total!==event.payload.total || accepted.facts.customerUuid!==event.payload.customerUuid ||
        accepted.facts.due!==0 || accepted.facts.payments.some(payment=>payment.method!=="cash")))
      throw new Error("Receipt evidence or tender mismatch. Review the original payment.");
    const data = event.payload.sale;
    const result = createSalePayloadSchema.safeParse(data);
    if (!result.success) throw new Error("Check sale field " + result.error.issues[0]!.path.join("."));
    if (!result.data.idempotencyKey || data.customerId !== null || (!event.payload.customerUuid && event.dependencies.length) ||
        ["approvalToken","discountApprovalToken","creditApprovalToken","pricingApprovalToken"].some(key => key in data) ||
        signEvent(result.data).digest !== sha256OfJson(data)) {
      throw new Error("Check sale key, customer dependency and unsupported sale fields. Do not transfer approval tokens.");
    }
    if (event.intent === "create" && (!event.counterId || !event.userId)) throw new Error("Missing checkout counter or cashier.");
  }
  return event;
}

export function matches(receipt: Receipt, event: StoreEvent) {
  return receipt.eventId === event.eventId && receipt.digest === event.digest &&
    receipt.kind === event.kind && receipt.entityId === event.entityId && receipt.reference === event.reference &&
    (event.kind === "sale" ? !!receipt.invoiceNumber && receipt.factsDigest===event.payload.accepted?.digest : receipt.invoiceNumber === null);
}
