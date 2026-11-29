import { and, desc, eq, gt, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commProviders } from "../../db/schema/comms.js";
import { purchaseCommunications } from "../../db/schema/purchaseCommunication.js";
import { businesses } from "../../db/schema/businesses.js";
import { decryptConfig } from "../../services/comms.js";
import { sendEmail } from "../../services/email/email.service.js";
import { recordAuditInTx } from "../../services/audit.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { escapeHtml } from "./docFormat.js";
import { getPurchaseDocumentPdf } from "./purchaseComms.service.js";
import {
  getPurchaseSendContext,
  purchaseSendBlockReason,
  type PurchaseSendContext,
} from "./whatsapp.service.js";

/**
 * Purchase order email with PDF attachment (Phase P3). The email carries
 * the SAME document the preview/print/download produce — one renderer, one
 * PDF engine. Results are recorded honestly: `sent` only when a provider
 * accepted the message (the console dev provider is a loud dry run and
 * stays marked `sent` like the rest of the comms stack), `failed` with the
 * error otherwise, and each retry is a NEW record.
 */

/** How the message will leave the system. */
export interface ResolvedEmailSender {
  kind: "resend" | "platform";
  /** Present for the business's own comms `resend` provider row. */
  apiKey?: string;
  from?: string;
  displayName?: string | null;
}

/**
 * Sender resolution: the business's own comms email provider (a `resend`
 * row with apiKey + from, configured under /comms-settings) wins so the
 * email leaves from the business's verified domain; otherwise the platform
 * EMAIL_PROVIDER (resend / console dry-run / none) carries it.
 */
export async function resolveEmailSender(
  businessId: number,
): Promise<ResolvedEmailSender> {
  const [row] = await db
    .select({
      providerKey: commProviders.providerKey,
      displayName: commProviders.displayName,
      configEncrypted: commProviders.configEncrypted,
    })
    .from(commProviders)
    .where(
      and(
        eq(commProviders.businessId, businessId),
        eq(commProviders.channel, "email"),
        eq(commProviders.isActive, true),
      ),
    )
    .orderBy(desc(commProviders.isDefault))
    .limit(1);

  if (row?.providerKey === "resend" && row.configEncrypted) {
    try {
      const config = decryptConfig(row.configEncrypted);
      if (
        typeof config.apiKey === "string" &&
        typeof config.from === "string"
      ) {
        return {
          kind: "resend",
          apiKey: config.apiKey,
          from: config.from,
          displayName: row.displayName,
        };
      }
    } catch {
      // Undecryptable config falls through to the platform sender.
    }
  }
  return { kind: "platform" };
}

export interface POEmailDeliveryResult {
  ok: boolean;
  provider: string;
  messageId?: string | null;
  error?: string;
}

type EmailDeliverer = (
  message: {
    to: string;
    subject: string;
    html: string;
    text: string;
    attachments: { filename: string; content: string }[];
  },
  sender: ResolvedEmailSender,
) => Promise<POEmailDeliveryResult>;

async function defaultDeliverer(
  message: Parameters<EmailDeliverer>[0],
  sender: ResolvedEmailSender,
): Promise<POEmailDeliveryResult> {
  if (sender.kind === "resend") {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sender.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: sender.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          attachments: message.attachments,
        }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        return {
          ok: false,
          provider: "resend",
          error: `Resend responded ${response.status}: ${body.slice(0, 300)}`,
        };
      }
      const payload = (await response.json().catch(() => null)) as {
        data?: { id?: string };
      } | null;
      return {
        ok: true,
        provider: "resend",
        messageId: payload?.data?.id ?? null,
      };
    } catch (err) {
      return {
        ok: false,
        provider: "resend",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  // Platform fallback (business has no comms email provider row).
  const result = await sendEmail(message);
  return {
    ok: result.ok,
    provider: result.provider,
    messageId: result.messageId ?? null,
    ...(result.error ? { error: result.error } : {}),
  };
}

let deliverer: EmailDeliverer = defaultDeliverer;

/** Test seam: swap in a fake transport (no network in CI). */
export function setEmailDelivererForTests(fn: EmailDeliverer | null): void {
  deliverer = fn ?? defaultDeliverer;
}

export function buildPurchaseEmailDraftContent(input: {
  businessName: string;
  supplierName: string | null;
  purchaseOrderNumber: string;
  itemCount: number;
  totalAmount: number | string;
  currency: string | null;
  expectedDeliveryDate: string | null;
}): { subject: string; message: string } {
  const supplierName = input.supplierName ?? "Supplier";
  return {
    subject: `Purchase Order ${input.purchaseOrderNumber} - ${input.businessName}`,
    message: [
      `Dear ${supplierName},`,
      "",
      `Please find attached our purchase order ${input.purchaseOrderNumber}.`,
      "",
      "Kindly review the requested products, quantities, and prices. Please confirm availability and the expected delivery date.",
      "",
      "If any product is unavailable or any price differs from the agreed price, please contact us before processing the order.",
      "",
      "Thank you,",
      input.businessName,
    ].join("\n"),
  };
}

/** Escaped, paragraph-split HTML body + the plain text fallback. */
export function buildEmailBodies(message: string): { html: string; text: string } {
  const paragraphs = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => `<p style="margin:0 0 12px">${escapeHtml(line)}</p>`)
    .join("");
  return {
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1f2937;line-height:1.5">${paragraphs}</div>`,
    text: message,
  };
}

function emailContextGuard(ctx: PurchaseSendContext): void {
  const blockReason = purchaseSendBlockReason(ctx);
  if (blockReason) {
    throw new ConflictError(blockReason);
  }
  if (!ctx.supplier) {
    throw new BadRequestError("This purchase has no supplier to email.");
  }
}

const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Accidental-duplicate guard (master rule): a `sent` email to the same
 * address within the window → 409 DUPLICATE_SEND unless explicitly
 * confirmed. Failed emails never trip the guard.
 */
async function assertNotDuplicate(
  businessId: number,
  purchaseId: number,
  to: string,
): Promise<void> {
  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const [recent] = await db
    .select({ id: purchaseCommunications.id })
    .from(purchaseCommunications)
    .where(
      and(
        eq(purchaseCommunications.businessId, businessId),
        eq(purchaseCommunications.purchaseId, purchaseId),
        eq(purchaseCommunications.channel, "email"),
        eq(purchaseCommunications.status, "sent"),
        sql`lower(${purchaseCommunications.recipient}) = ${to.toLowerCase()}`,
        gt(purchaseCommunications.createdAt, since),
      ),
    )
    .limit(1);
  if (recent) {
    throw new ConflictError(
      "An email to this address was sent less than 5 minutes ago — resend anyway?",
      "DUPLICATE_SEND",
    );
  }
}

export interface EmailDraft {
  canSend: boolean;
  reason: string | null;
  purchaseOrderNumber: string;
  supplierName: string | null;
  /** Supplier's stored email — null when the user must type one. */
  to: string | null;
  subject: string;
  message: string;
  attachmentFilename: string;
  itemCount: number;
  /** Shown to the user before resending (master §5.4 revision confirmation). */
  purchaseRevision: number;
}

/** GET .../communications/email-draft — the compose flow's starting point. */
export async function getEmailDraft(
  businessId: number,
  purchaseId: number,
): Promise<EmailDraft> {
  const ctx = await getPurchaseSendContext(businessId, purchaseId);
  const blockReason = purchaseSendBlockReason(ctx);
  const [business] = await db
    .select({ name: businesses.name, currency: businesses.currency })
    .from(businesses)
    .where(eq(businesses.id, businessId))
    .limit(1);

  let reason = blockReason;
  if (!reason && !ctx.supplier) {
    reason = "This purchase has no supplier to email.";
  }

  const content = buildPurchaseEmailDraftContent({
    businessName: business?.name ?? "",
    supplierName: ctx.supplier?.name ?? null,
    purchaseOrderNumber: ctx.purchase.purchaseOrderNumber,
    itemCount: ctx.itemCount,
    totalAmount: ctx.purchase.totalAmount,
    currency: business?.currency ?? null,
    expectedDeliveryDate: ctx.purchase.expectedDeliveryDate,
  });

  return {
    canSend: reason === null,
    reason,
    purchaseOrderNumber: ctx.purchase.purchaseOrderNumber,
    supplierName: ctx.supplier?.name ?? null,
    to: ctx.supplier?.id != null ? (ctx.supplier.email ?? null) : null,
    subject: content.subject,
    message: content.message,
    attachmentFilename: `${ctx.purchase.purchaseOrderNumber}.pdf`,
    itemCount: ctx.itemCount,
    purchaseRevision: ctx.purchase.purchaseRevision,
  };
}

export interface SentPurchaseEmail {
  id: number;
  status: "sent" | "failed";
  to: string;
  subject: string;
  provider: string;
  providerMessageId: string | null;
  errorMessage: string | null;
  attachmentFilename: string;
  /** True when the platform console provider dry-ran the message. */
  dryRun: boolean;
}

async function sendAndRecord(input: {
  businessId: number;
  purchaseId: number;
  activeLocationId: number;
  userId: number;
  to: string;
  subject: string;
  message: string;
}): Promise<SentPurchaseEmail> {
  const ctx = await getPurchaseSendContext(input.businessId, input.purchaseId);
  emailContextGuard(ctx);

  // The attachment is the same PDF the download endpoint serves.
  const document = await getPurchaseDocumentPdf(
    input.businessId,
    input.purchaseId,
    input.activeLocationId,
  );

  const sender = await resolveEmailSender(input.businessId);
  const bodies = buildEmailBodies(input.message);
  const result = await deliverer(
    {
      to: input.to,
      subject: input.subject,
      html: bodies.html,
      text: bodies.text,
      attachments: [
        {
          filename: document.filename,
          content: document.pdf.toString("base64"),
        },
      ],
    },
    sender,
  );

  const status: "sent" | "failed" = result.ok ? "sent" : "failed";
  const dryRun =
    sender.kind === "platform" &&
    (result.provider === "console" || result.provider === "none");

  const communication = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(purchaseCommunications)
      .values({
        businessId: input.businessId,
        purchaseId: input.purchaseId,
        supplierId: ctx.supplier!.id,
        channel: "email",
        status,
        recipient: input.to,
        subject: input.subject,
        messageSnapshot: input.message,
        providerMessageId: result.messageId ?? null,
        errorMessage: result.error ?? null,
        purchaseRevision: ctx.purchase.purchaseRevision,
        createdByUserId: input.userId,
        ...(result.ok ? { sentAt: new Date() } : {}),
      })
      .returning();
    await recordAuditInTx(tx, {
      businessId: input.businessId,
      actorUserId: input.userId,
      action: status === "sent"
        ? "purchase_communication.sent"
        : "purchase_communication.failed",
      entityType: "purchase",
      entityId: input.purchaseId,
      metadata: {
        communicationId: row!.id,
        channel: "email",
        provider: result.provider,
        purchaseOrderNumber: ctx.purchase.purchaseOrderNumber,
        attachment: document.filename,
      },
    });
    return row!;
  });

  return {
    id: communication.id,
    status,
    to: input.to,
    subject: input.subject,
    provider: result.provider,
    providerMessageId: communication.providerMessageId,
    errorMessage: communication.errorMessage,
    attachmentFilename: document.filename,
    dryRun,
  };
}

/**
 * POST .../communications/email — sends the PO email with the PDF attached
 * and records the provider's actual result.
 */
export async function sendPurchaseOrderEmail(
  businessId: number,
  purchaseId: number,
  activeLocationId: number,
  userId: number,
  input: { to: string; subject: string; message: string; confirmDuplicate?: boolean | undefined },
): Promise<SentPurchaseEmail> {
  if (input.confirmDuplicate !== true) {
    await assertNotDuplicate(businessId, purchaseId, input.to);
  }
  return sendAndRecord({
    businessId,
    purchaseId,
    activeLocationId,
    userId,
    to: input.to,
    subject: input.subject,
    message: input.message,
  });
}

/**
 * POST .../communications/:commId/retry — retries a FAILED email as a NEW
 * record (each attempt is separate history), reusing the original
 * recipient/subject/message. Duplicate guard applies (a prior `sent` to
 * the same address inside the window still needs confirmation).
 */
export async function retryFailedPurchaseEmail(
  businessId: number,
  purchaseId: number,
  communicationId: number,
  activeLocationId: number,
  userId: number,
  confirmDuplicate = false,
): Promise<SentPurchaseEmail> {
  const [original] = await db
    .select({
      id: purchaseCommunications.id,
      channel: purchaseCommunications.channel,
      status: purchaseCommunications.status,
      recipient: purchaseCommunications.recipient,
      subject: purchaseCommunications.subject,
      messageSnapshot: purchaseCommunications.messageSnapshot,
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
  if (!original) {
    throw new NotFoundError("Communication record not found.");
  }
  if (original.channel !== "email") {
    throw new BadRequestError("Only email communications can be retried.");
  }
  if (original.status !== "failed") {
    throw new ConflictError("Only a failed email can be retried.");
  }
  if (confirmDuplicate !== true) {
    await assertNotDuplicate(businessId, purchaseId, original.recipient ?? "");
  }
  return sendAndRecord({
    businessId,
    purchaseId,
    activeLocationId,
    userId,
    to: original.recipient ?? "",
    subject: original.subject ?? "",
    message: original.messageSnapshot ?? "",
  });
}
