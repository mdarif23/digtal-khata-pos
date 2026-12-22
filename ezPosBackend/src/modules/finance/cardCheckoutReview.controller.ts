import type { Request, Response } from "express";
import { and, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { posCardCheckouts } from "../../db/schema/posCardCheckouts.js";
import { getBusinessId } from "../../middleware/business.js";
import { recordAudit, recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { checkoutScope, finalizeVerifiedCardCheckout, releaseQuotationClaim } from "../sales/posCardCheckout.service.js";
import { releaseCardStockInTx } from "../sales/posCardStockHolds.js";

const PAGE_SIZE = 25;
// Normally finalization follows provider verification immediately. A stale
// in-flight row becomes visible too, so a process crash cannot hide money.
const readyForReview = and(eq(posCardCheckouts.status, "review"), or(
  isNotNull(posCardCheckouts.reviewReason),
  isNull(posCardCheckouts.verifiedAt),
  sql`${posCardCheckouts.verifiedAt} < now() - interval '1 minute'`,
));

export async function list(req: Request, res: Response) {
  try {
    const query = z.object({
      view: z.enum(["open", "resolved"]).default("open"),
      page: z.coerce.number().int().min(1).max(10_000).default(1),
    }).safeParse(req.query);
    if (!query.success) throw new BadRequestError("Invalid review filters.");
    const { page, view } = query.data;
    const rows = await db.select({
      checkoutId: posCardCheckouts.checkoutId,
      transactionId: posCardCheckouts.transactionId,
      paymentMethod: posCardCheckouts.paymentMethod,
      providerInvoiceId: posCardCheckouts.providerInvoiceId,
      providerReference: posCardCheckouts.providerReference,
      providerAmount: posCardCheckouts.providerAmount,
      amount: posCardCheckouts.amount,
      location: locations.name,
      status: posCardCheckouts.status,
      reason: posCardCheckouts.reviewReason,
      createdAt: posCardCheckouts.createdAt,
      verifiedAt: posCardCheckouts.verifiedAt,
      reviewedAt: posCardCheckouts.reviewedAt,
      refundReference: posCardCheckouts.refundReference,
      refundNote: posCardCheckouts.refundNote,
      saleId: posCardCheckouts.saleId,
    }).from(posCardCheckouts).leftJoin(locations, and(
      eq(locations.id, posCardCheckouts.locationId),
      eq(locations.businessId, posCardCheckouts.businessId),
    )).where(and(
      eq(posCardCheckouts.businessId, getBusinessId(req)),
      view === "open" ? readyForReview : isNotNull(posCardCheckouts.reviewedAt),
    )).orderBy(desc(view === "open" ? posCardCheckouts.createdAt : posCardCheckouts.reviewedAt),
      desc(posCardCheckouts.checkoutId)).limit(PAGE_SIZE + 1).offset((page - 1) * PAGE_SIZE);
    return res.json({ rows: rows.slice(0, PAGE_SIZE), hasNext: rows.length > PAGE_SIZE });
  } catch (error) {
    return sendSafeError(res, error, "Unable to load payment reviews.");
  }
}

function reviewScope(req: Request) {
  const id = z.uuid().safeParse(req.params.checkoutId);
  if (!id.success) throw new BadRequestError("Invalid card checkout ID.");
  return and(checkoutScope(getBusinessId(req), id.data), readyForReview);
}

export async function retry(req: Request, res: Response) {
  try {
    const [checkout] = await db.select().from(posCardCheckouts).where(reviewScope(req));
    if (!checkout) throw new NotFoundError("Open card payment review not found.");
    const result = await finalizeVerifiedCardCheckout(checkout, req.user!.id);
    if (result.status !== "completed") {
      await recordAudit({
        businessId: checkout.businessId, actorUserId: req.user!.id, locationId: checkout.locationId,
        action: "sale.card_checkout_review_retry", entityType: "pos_card_checkout",
        metadata: { checkoutId: checkout.checkoutId, status: result.status, reason: result.reviewReason },
      });
    }
    return res.json({ status: result.status, reason: result.reviewReason, saleId: result.saleId });
  } catch (error) {
    return sendSafeError(res, error, "Unable to retry sale finalization.");
  }
}

export async function recordRefund(req: Request, res: Response) {
  try {
    const parsed = z.object({
      reference: z.string().trim().min(4).max(120),
      note: z.string().trim().min(5).max(500),
    }).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter the completed refund reference and a review note.");
    const scope = reviewScope(req);
    await db.transaction(async (tx) => {
      const [checkout] = await tx.update(posCardCheckouts).set({
        status: "refunded", reviewedAt: new Date(), reviewedBy: req.user!.id,
        refundReference: parsed.data.reference, refundNote: parsed.data.note,
      }).where(scope).returning();
      if (!checkout) throw new NotFoundError("Open card payment review not found.");
      await releaseCardStockInTx(tx, checkout.businessId, checkout.checkoutId);
      await releaseQuotationClaim(tx,checkout);
      await recordAuditInTx(tx, {
        businessId: checkout.businessId, actorUserId: req.user!.id, locationId: checkout.locationId,
        action: "sale.card_checkout_external_refund_recorded", entityType: "pos_card_checkout",
        metadata: { checkoutId: checkout.checkoutId, amount: checkout.providerAmount ?? checkout.amount },
      });
    });
    return res.json({ status: "refunded" });
  } catch (error) {
    const err = error as { cause?: { constraint?: string } } | null;
    if (err?.cause?.constraint === "pos_card_checkouts_refund_reference_uq") {
      return sendSafeError(res, new ConflictError("This refund reference has already been recorded."), "");
    }
    return sendSafeError(res, error, "Unable to record the external refund.");
  }
}
