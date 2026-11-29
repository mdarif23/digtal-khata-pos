import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { purchaseCommunications } from "../../db/schema/purchaseCommunication.js";
import { purchases } from "../../db/schema/purchases.js";
import { purchaseItems } from "../../db/schema/purchaseItems.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { users } from "../../db/schema/users.js";
import { businesses } from "../../db/schema/businesses.js";
import { recordAuditInTx } from "../../services/audit.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { formatDocumentDate, formatMoney } from "./docFormat.js";
import type { PrepareWhatsAppInput } from "./communication.schema.js";

/**
 * WhatsApp Click-to-Chat (Phase P2). Evidence-based communication states
 * only: `prepared` (the record was created with the message the user will
 * send) → `opened` (the wa.me window was opened on the device) →
 * `confirmed` (the user says they pressed send). NOTHING here claims
 * delivery or a read — Click-to-Chat cannot verify either.
 *
 * The recipient is ALWAYS resolved from the supplier's stored numbers on
 * the backend — the frontend never supplies a phone number (master rule:
 * never trust frontend-supplied recipient data).
 */

/** Recipient resolution: dedicated WhatsApp number first, phone fallback. */
export type RecipientSource = "whatsapp_number" | "phone";

/**
 * Normalizes a supplier phone/WhatsApp number into international digits
 * (no `+`) for wa.me links. Bangladesh-aware (017…, +880…, 880…) and
 * tolerant of other E.164 numbers; null when implausible.
 * Mirrors the frontend's due-management `normalizeBangladeshPhone` for BD
 * numbers and relaxes it for international suppliers.
 */
export function normalizeWhatsAppNumber(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D+/g, "");
  if (!digits) return null;

  if (digits.startsWith("880")) {
    return /^8801[3-9]\d{8}$/.test(digits) ? digits : null;
  }
  if (digits.startsWith("0")) {
    const normalized = `880${digits.slice(1)}`;
    return /^8801[3-9]\d{8}$/.test(normalized) ? normalized : null;
  }
  // Other countries: ITU E.164 country code + subscriber number (8-15 digits).
  if (/^[1-9]\d{7,14}$/.test(digits)) return digits;
  return null;
}

export function buildWhatsAppUrl(
  phone: string,
  message: string,
): string {
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

/** The default Click-to-Chat message (master prompt §4.3 template). */
export function buildWhatsAppDraftMessage(input: {
  businessName: string;
  supplierName: string | null;
  purchaseOrderNumber: string;
  totalAmount: number | string;
  currency: string | null;
  itemCount: number;
  expectedDeliveryDate: string | Date | null;
}): string {
  const supplierGreeting = input.supplierName
    ? `Hello ${input.supplierName},`
    : "Hello,";
  const expectedDelivery = input.expectedDeliveryDate
    ? formatDocumentDate(input.expectedDeliveryDate)
    : "Not specified";
  return [
    supplierGreeting,
    "",
    "Please find our purchase order details.",
    "",
    `Purchase Order: ${input.purchaseOrderNumber}`,
    `Business: ${input.businessName}`,
    `Total Amount: ${formatMoney(input.totalAmount, input.currency)}`,
    `Items: ${input.itemCount}`,
    `Expected Delivery: ${expectedDelivery}`,
    "",
    "Please review the purchase order and confirm availability and expected delivery.",
    "",
    "Thank you,",
    input.businessName,
  ].join("\n");
}

/** Shared send-guard data for one purchase. */
export interface PurchaseSendContext {
  purchase: {
    id: number;
    supplierId: number | null;
    status: string;
    purchaseOrderNumber: string;
    totalAmount: number | string;
    expectedDeliveryDate: string | null;
    purchaseRevision: number;
  };
  supplier: {
    id: number;
    name: string;
    phone: string | null;
    whatsappNumber: string | null;
    /** Used by the email channel (Phase P3) for the draft "to". */
    email: string | null;
  } | null;
  itemCount: number;
  receivedQuantity: number;
  cancelledQuantity: number;
}

export async function getPurchaseSendContext(
  businessId: number,
  purchaseId: number,
): Promise<PurchaseSendContext> {
  const [purchase] = await db
    .select({
      id: purchases.id,
      supplierId: purchases.supplierId,
      status: purchases.status,
      purchaseOrderNumber: purchases.purchaseOrderNumber,
      totalAmount: purchases.totalAmount,
      expectedDeliveryDate: purchases.expectedDeliveryDate,
      purchaseRevision: purchases.purchaseRevision,
    })
    .from(purchases)
    .where(and(eq(purchases.id, purchaseId), eq(purchases.businessId, businessId)))
    .limit(1);
  if (!purchase) {
    throw new NotFoundError("Purchase order not found.");
  }

  const [itemAgg] = await db
    .select({
      itemCount: sql<number>`COUNT(*)::int`,
      received: sql<string>`COALESCE(SUM(${purchaseItems.receivedQuantity}), 0)`,
      cancelled: sql<string>`COALESCE(SUM(${purchaseItems.cancelledQuantity}), 0)`,
    })
    .from(purchaseItems)
    .where(
      and(
        eq(purchaseItems.purchaseId, purchaseId),
        eq(purchaseItems.businessId, businessId),
      ),
    );

  let supplier: PurchaseSendContext["supplier"] = null;
  if (purchase.supplierId !== null) {
    const [row] = await db
      .select({
        id: suppliers.id,
        name: suppliers.name,
        phone: suppliers.phone,
        whatsappNumber: suppliers.whatsappNumber,
        email: suppliers.email,
      })
      .from(suppliers)
      .where(
        and(eq(suppliers.id, purchase.supplierId), eq(suppliers.businessId, businessId)),
      )
      .limit(1);
    supplier = row ?? null;
  }

  return {
    purchase,
    supplier,
    itemCount: itemAgg?.itemCount ?? 0,
    receivedQuantity: Number(itemAgg?.received ?? 0),
    cancelledQuantity: Number(itemAgg?.cancelled ?? 0),
  };
}

/**
 * Why a purchase cannot be sent, or null when it can. Received goods never
 * need a PO sent; a fully-cancelled purchase (zero accepted, some written
 * off) is dead. Fully-received-but-returned purchases still allow sends —
 * a supplier conversation may continue after a return.
 */
export function purchaseSendBlockReason(ctx: PurchaseSendContext): string | null {
  if (ctx.purchase.status === "received") {
    return "This purchase order is fully received — there is nothing left to send.";
  }
  if (
    ctx.receivedQuantity === 0 &&
    ctx.cancelledQuantity > 0
  ) {
    return "This purchase order is fully cancelled.";
  }
  return null;
}

export interface WhatsAppDraft {
  canSend: boolean;
  reason: string | null;
  purchaseOrderNumber: string;
  supplierName: string | null;
  /** Normalized international digits (no +) of the number that will be used. */
  recipientPhone: string | null;
  recipientSource: RecipientSource | null;
  /** The other stored number (normalized) when it differs, for the chooser. */
  alternativePhone: string | null;
  message: string;
  itemCount: number;
  totalAmount: number | string;
  expectedDeliveryDate: string | null;
  /** Shown to the user before resending (master §5.4 revision confirmation). */
  purchaseRevision: number;
}

/**
 * Recipient resolution — three states, never trusting a client-supplied
 * number: `undefined` = default (dedicated WhatsApp number first, phone
 * fallback), `true` = force the WhatsApp number, `false` = force the
 * phone. A forced choice that is missing/invalid resolves to null so the
 * caller can reject the send.
 */
function resolveRecipient(
  supplier: PurchaseSendContext["supplier"],
  useWhatsAppNumber: boolean | undefined,
): { phone: string | null; source: RecipientSource | null; alternative: string | null } {
  if (!supplier) return { phone: null, source: null, alternative: null };
  const whatsapp = normalizeWhatsAppNumber(supplier.whatsappNumber);
  const phone = normalizeWhatsAppNumber(supplier.phone);
  let preferred: string | null;
  let source: RecipientSource;
  if (useWhatsAppNumber === undefined) {
    preferred = whatsapp ?? phone;
    source = whatsapp ? "whatsapp_number" : "phone";
  } else if (useWhatsAppNumber) {
    preferred = whatsapp;
    source = "whatsapp_number";
  } else {
    preferred = phone;
    source = "phone";
  }
  const other = preferred === whatsapp ? phone : whatsapp;
  return {
    phone: preferred,
    source: preferred ? source : null,
    alternative: other && other !== preferred ? other : null,
  };
}

/** GET .../whatsapp-draft — the template + recipient the send flow starts from. */
export async function getWhatsAppDraft(
  businessId: number,
  purchaseId: number,
): Promise<WhatsAppDraft> {
  const ctx = await getPurchaseSendContext(businessId, purchaseId);
  const blockReason = purchaseSendBlockReason(ctx);
  const recipient = resolveRecipient(ctx.supplier, undefined);
  const [business] = await db
    .select({ name: businesses.name, currency: businesses.currency })
    .from(businesses)
    .where(eq(businesses.id, businessId))
    .limit(1);

  let reason = blockReason;
  if (!reason && !ctx.supplier) reason = "This purchase has no supplier to message.";
  if (!reason && !recipient.phone) {
    reason =
      "No usable WhatsApp/phone number on file for this supplier. Add one on the supplier record first.";
  }

  return {
    canSend: reason === null,
    reason,
    purchaseOrderNumber: ctx.purchase.purchaseOrderNumber,
    supplierName: ctx.supplier?.name ?? null,
    recipientPhone: recipient.phone,
    recipientSource: recipient.source,
    alternativePhone: recipient.alternative,
    message: buildWhatsAppDraftMessage({
      businessName: business?.name ?? "",
      supplierName: ctx.supplier?.name ?? null,
      purchaseOrderNumber: ctx.purchase.purchaseOrderNumber,
      totalAmount: ctx.purchase.totalAmount,
      currency: business?.currency ?? null,
      itemCount: ctx.itemCount,
      expectedDeliveryDate: ctx.purchase.expectedDeliveryDate,
    }),
    itemCount: ctx.itemCount,
    totalAmount: ctx.purchase.totalAmount,
    expectedDeliveryDate: ctx.purchase.expectedDeliveryDate,
    purchaseRevision: ctx.purchase.purchaseRevision,
  };
}

export interface PreparedWhatsAppCommunication {
  id: number;
  status: string;
  recipientPhone: string;
  waMeUrl: string;
  purchaseRevision: number;
}

/**
 * POST .../communications/whatsapp-prepared — records the message the user
 * is about to send and returns the wa.me deep link. Sending itself happens
 * on the user's device; the record stays `prepared` until the UI reports
 * the window opened, and `confirmed` only when the user says so.
 */
export async function prepareWhatsAppCommunication(
  businessId: number,
  purchaseId: number,
  userId: number,
  input: PrepareWhatsAppInput,
): Promise<PreparedWhatsAppCommunication> {
  const ctx = await getPurchaseSendContext(businessId, purchaseId);
  const blockReason = purchaseSendBlockReason(ctx);
  if (blockReason) {
    throw new ConflictError(blockReason);
  }
  if (!ctx.supplier) {
    throw new BadRequestError("This purchase has no supplier to message.");
  }
  const recipient = resolveRecipient(ctx.supplier, input.useWhatsAppNumber === true);
  if (!recipient.phone) {
    throw new BadRequestError(
      "No usable WhatsApp/phone number on file for this supplier. Add one on the supplier record first.",
    );
  }

  const waMeUrl = buildWhatsAppUrl(recipient.phone, input.message);
  const communication = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(purchaseCommunications)
      .values({
        businessId,
        purchaseId,
        supplierId: ctx.supplier!.id,
        channel: "whatsapp",
        status: "prepared",
        recipient: recipient.phone,
        messageSnapshot: input.message,
        purchaseRevision: ctx.purchase.purchaseRevision,
        createdByUserId: userId,
      })
      .returning();
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: userId,
      action: "purchase_communication.prepared",
      entityType: "purchase",
      entityId: purchaseId,
      metadata: {
        communicationId: row!.id,
        channel: "whatsapp",
        purchaseOrderNumber: ctx.purchase.purchaseOrderNumber,
        recipientSource: recipient.source,
      },
    });
    return row!;
  });

  return {
    id: communication.id,
    status: communication.status,
    recipientPhone: communication.recipient ?? recipient.phone,
    waMeUrl,
    purchaseRevision: communication.purchaseRevision,
  };
}

/** Loads one communication scoped to the purchase + business (IDOR guard). */
async function getOwnedCommunication(
  businessId: number,
  purchaseId: number,
  communicationId: number,
): Promise<{ id: number; channel: string; status: string }> {
  const [row] = await db
    .select({
      id: purchaseCommunications.id,
      channel: purchaseCommunications.channel,
      status: purchaseCommunications.status,
    })
    .from(purchaseCommunications)
    .where(
      and(
        eq(purchaseCommunications.id, communicationId),
        eq(purchaseCommunications.purchaseId, purchaseId),
        eq(purchaseCommunications.businessId, businessId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new NotFoundError("Communication record not found.");
  }
  return row;
}

/**
 * PATCH .../communications/:commId/status — the honest transition
 * `prepared → opened` (the wa.me window opened on the device). WhatsApp
 * records only; idempotent on repeat.
 */
export async function markWhatsAppOpened(
  businessId: number,
  purchaseId: number,
  communicationId: number,
): Promise<{ id: number; status: string }> {
  const row = await getOwnedCommunication(businessId, purchaseId, communicationId);
  if (row.channel !== "whatsapp") {
    throw new BadRequestError("Only WhatsApp communications track the opened state.");
  }
  if (row.status === "prepared") {
    const [updated] = await db
      .update(purchaseCommunications)
      .set({ status: "opened" })
      .where(eq(purchaseCommunications.id, communicationId))
      .returning({ id: purchaseCommunications.id, status: purchaseCommunications.status });
    return updated!;
  }
  if (row.status === "opened") {
    return { id: row.id, status: row.status };
  }
  throw new ConflictError(
    "This communication was already confirmed as sent — the opened state can no longer change.",
  );
}

/**
 * POST .../communications/:commId/confirm-sent — the user attests the
 * message left their device. Never implies delivery. Idempotent.
 */
export async function confirmWhatsAppSent(
  businessId: number,
  purchaseId: number,
  communicationId: number,
  userId: number,
): Promise<{ id: number; status: string; sentAt: Date | null }> {
  const row = await getOwnedCommunication(businessId, purchaseId, communicationId);
  if (row.channel !== "whatsapp") {
    throw new BadRequestError("Only WhatsApp communications support user confirmation.");
  }
  if (row.status === "confirmed") {
    const [current] = await db
      .select({
        id: purchaseCommunications.id,
        status: purchaseCommunications.status,
        sentAt: purchaseCommunications.sentAt,
      })
      .from(purchaseCommunications)
      .where(eq(purchaseCommunications.id, communicationId))
      .limit(1);
    return current!;
  }
  if (row.status !== "prepared" && row.status !== "opened") {
    throw new ConflictError("Only a prepared or opened WhatsApp message can be confirmed.");
  }
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(purchaseCommunications)
      .set({ status: "confirmed", sentAt: new Date() })
      .where(eq(purchaseCommunications.id, communicationId))
      .returning({
        id: purchaseCommunications.id,
        status: purchaseCommunications.status,
        sentAt: purchaseCommunications.sentAt,
      });
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: userId,
      action: "purchase_communication.confirmed",
      entityType: "purchase",
      entityId: purchaseId,
      metadata: {
        communicationId,
        channel: "whatsapp",
        priorStatus: row.status,
      },
    });
    return updated!;
  });
}

export interface PurchaseCommunicationRow {
  id: number;
  channel: string;
  status: string;
  recipient: string | null;
  subject: string | null;
  messageSnapshot: string | null;
  errorMessage: string | null;
  providerMessageId: string | null;
  purchaseRevision: number;
  createdAt: Date;
  sentAt: Date | null;
  actorName: string | null;
}

/** GET .../communications — bounded history (latest first, offset paging). */
export async function listCommunications(
  businessId: number,
  purchaseId: number,
  limit: number,
  offset: number,
): Promise<{ communications: PurchaseCommunicationRow[]; total: number }> {
  // Uniform 404 for a foreign purchase — the scoped query alone would
  // silently return an empty list for another business's purchase.
  await getPurchaseSendContext(businessId, purchaseId);
  const [communications, [countRow]] = await Promise.all([
    db
      .select({
        id: purchaseCommunications.id,
        channel: purchaseCommunications.channel,
        status: purchaseCommunications.status,
        recipient: purchaseCommunications.recipient,
        subject: purchaseCommunications.subject,
        messageSnapshot: purchaseCommunications.messageSnapshot,
        errorMessage: purchaseCommunications.errorMessage,
        providerMessageId: purchaseCommunications.providerMessageId,
        purchaseRevision: purchaseCommunications.purchaseRevision,
        createdAt: purchaseCommunications.createdAt,
        sentAt: purchaseCommunications.sentAt,
        actorName: users.fullName,
      })
      .from(purchaseCommunications)
      .leftJoin(users, eq(users.id, purchaseCommunications.createdByUserId))
      .where(
        and(
          eq(purchaseCommunications.purchaseId, purchaseId),
          eq(purchaseCommunications.businessId, businessId),
        ),
      )
      .orderBy(desc(purchaseCommunications.createdAt), asc(purchaseCommunications.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(purchaseCommunications)
      .where(
        and(
          eq(purchaseCommunications.purchaseId, purchaseId),
          eq(purchaseCommunications.businessId, businessId),
        ),
      ),
  ]);
  return { communications, total: countRow?.total ?? 0 };
}
