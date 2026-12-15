import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { businesses } from "../../db/schema/businesses.js";
import { locations } from "../../db/schema/locations.js";
import { db } from "../../db/schema/index.js";
import { supplierQuotations, supplierQuotationCommunications as communications } from "../../db/schema/supplierQuotations.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { escapeHtml } from "../purchaseComms/docFormat.js";
import { buildEmailBodies, deliverSupplierEmail } from "../purchaseComms/email.send.js";
import { renderHtmlToPdf } from "../purchaseComms/pdf.service.js";
import { buildWhatsAppUrl, normalizeWhatsAppNumber } from "../purchaseComms/whatsapp.service.js";
import { getRfqSupplier, scopedQuotation, type Scope } from "./supplierQuotation.service.js";

type Context = Awaited<ReturnType<typeof scopedQuotation>>;
type Status = typeof communications.$inferSelect.status;

async function documentFor(tx: typeof db | Tx, { quotation, request }: Context) {
  const [origin] = await tx.select({
    buyer: businesses.name, location: locations.name, address: locations.address, city: locations.city,
  }).from(locations).innerJoin(businesses, eq(businesses.id, locations.businessId))
    .where(and(eq(locations.id, request.locationId), eq(locations.businessId, request.businessId)));
  if (!origin) throw new NotFoundError("Quotation request location not found.");
  const destination = [origin.location, origin.address, origin.city].filter(Boolean).join(", ");
  const subject = `Request for quotation #${request.id} · ${origin.buyer}`;
  const lines = request.items.map((item) => `${item.label}: ${item.quantity} ${item.baseUnit}`);
  const message = [
    `Dear ${quotation.supplierName},`, "", `Please quote the following items in ${request.currency} for ${request.title}.`,
    ...lines, `Deliver to ${destination}`, request.notes ?? "",
    "Include pricing, applicable discounts and taxes, freight, expected delivery, payment terms, and quote validity.",
    `Please reference RFQ #${request.id} in your reply.`,
  ].join("\n");
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>${escapeHtml(subject)}</title>
    <style>body{font:14px system-ui,sans-serif;color:#17212b;margin:30px} h1{font-size:22px}li{margin:6px 0}</style></head>
    <body><h1>${escapeHtml(subject)}</h1><p>${escapeHtml(request.title)} · ${escapeHtml(quotation.supplierName)}</p>
    <ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>
    <p>Deliver to ${escapeHtml(destination)}</p><p>Quote currency ${escapeHtml(request.currency)}</p><p>${escapeHtml(request.notes ?? "")}</p>
    <p>Include discounts, taxes, freight, delivery date, payment terms, and validity.</p></body></html>`;
  return { subject, message, html, filename: `RFQ-${request.id}-${quotation.id}.pdf` };
}

export async function getRfqPdf(scope: Scope, id: number) {
  const document = await documentFor(db, await scopedQuotation(db, scope, id));
  return { pdf: await renderHtmlToPdf(document.html), filename: document.filename };
}

function messageScope(scope: Scope, quotationId: number) {
  return and(eq(communications.quotationId, quotationId), eq(communications.businessId, scope.businessId),
    eq(communications.locationId, scope.locationId));
}

async function markRequested(tx: Tx, scope: Scope, quotationId: number) {
  await tx.update(supplierQuotations).set({ status: "requested" })
    .where(and(eq(supplierQuotations.id, quotationId), eq(supplierQuotations.businessId, scope.businessId),
      eq(supplierQuotations.locationId, scope.locationId), eq(supplierQuotations.status, "draft")));
}

export async function contactSupplier(scope: Scope, id: number, channel: "whatsapp" | "email", resend: boolean) {
  const claim = await db.transaction(async (tx) => {
    const ctx = await scopedQuotation(tx, scope, id, true);
    if (ctx.quotation.version !== 0) throw new ConflictError("A quotation response has already been recorded.");
    const supplier = await getRfqSupplier(tx, scope, ctx.quotation.supplierId);
    const rawEmail = z.email().safeParse(supplier.email);
    const recipient = channel === "email" ? (rawEmail.success ? rawEmail.data : null)
      : normalizeWhatsAppNumber(supplier.whatsappNumber) ?? normalizeWhatsAppNumber(supplier.phone);
    if (!recipient) throw new BadRequestError("Save a valid contact on this supplier before sending a request.");
    const document = await documentFor(tx, ctx);
    const [previous] = await tx.select().from(communications)
      .where(and(messageScope(scope, id), eq(communications.channel, channel)))
      .orderBy(desc(communications.id)).limit(1);
    if (previous && channel === "email") {
      const age = Date.now() - previous.createdAt.getTime();
      if (previous.status === "sending" && age < 300_000) throw new ConflictError("The previous email attempt is still in progress.");
      if (!resend) {
        throw new ConflictError("An email was already attempted. Review its status before explicitly resending.");
      }
    }
    const [record] = await tx.insert(communications).values({
      businessId: scope.businessId, locationId: scope.locationId, createdBy: scope.actorUserId, quotationId: id,
      channel, recipient, message: document.message, status: channel === "email" ? "sending" : "prepared",
    }).returning();
    return { record: record!, document };
  });

  if (channel === "whatsapp") {
    return { id: claim.record.id, status: "prepared", url: buildWhatsAppUrl(claim.record.recipient, claim.record.message) };
  }

  let status: Status = "failed";
  let providerMessageId: string | null = null;
  try {
    const pdf = await renderHtmlToPdf(claim.document.html);
    const result = await deliverSupplierEmail(scope.businessId, {
      to: claim.record.recipient, subject: claim.document.subject, ...buildEmailBodies(claim.record.message),
      attachments: [{ filename: claim.document.filename, content: pdf.toString("base64") }],
    });
    if (result.ok && result.provider !== "console" && result.provider !== "none") {
      status = "sent";
      providerMessageId = result.messageId ?? null;
    }
  } catch {
    // Keep unsuccessful attempts visible and allow a deliberate retry.
  }

  await db.transaction(async (tx) => {
    await scopedQuotation(tx, scope, id, true);
    await tx.update(communications).set({ status, providerMessageId, updatedAt: new Date() })
      .where(and(messageScope(scope, id), eq(communications.id, claim.record.id)));
    if (status === "sent") await markRequested(tx, scope, id);
    await recordAuditInTx(tx, { ...scope, action: `supplier_quotation.email_${status}`,
      entityType: "supplier_quotation", entityId: id, metadata: { communicationId: claim.record.id } });
  });
  return { id: claim.record.id, status };
}

export function confirmWhatsApp(scope: Scope, id: number, messageId: number) {
  return db.transaction(async (tx) => {
    await scopedQuotation(tx, scope, id, true);
    const filter = and(messageScope(scope, id), eq(communications.id, messageId), eq(communications.channel, "whatsapp"));
    const [row] = await tx.select({ id: communications.id, status: communications.status }).from(communications).where(filter);
    if (!row) throw new NotFoundError("WhatsApp request not found.");
    if (row.status === "prepared") {
      await tx.update(communications).set({ status: "confirmed", updatedAt: new Date() }).where(filter);
      await markRequested(tx, scope, id);
      await recordAuditInTx(tx, { ...scope, action: "supplier_quotation.whatsapp_confirmed",
        entityType: "supplier_quotation", entityId: id, metadata: { communicationId: messageId } });
    }
    return { id: messageId, status: "confirmed" };
  });
}
