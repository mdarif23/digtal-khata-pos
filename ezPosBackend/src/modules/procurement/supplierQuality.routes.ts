import { and, eq, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { purchaseReceivingRecords as receipts } from "../../db/schema/purchaseReceivingRecords.js";
import { purchases } from "../../db/schema/purchases.js";
import { supplierQualityReviews as reviews } from "../../db/schema/supplierPerformance.js";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";

const id = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive().max(2147483647));
const quantity = z.number().min(0).max(999999999.999)
  .refine((value) => Math.abs(Math.round(value * 1000) - value * 1000) < 0.0002);
const verification = z.strictObject({
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  inspectedQuantity: quantity.refine((value) => value > 0),
  supplierDefects: quantity,
  otherDefects: quantity,
  unattributedDefects: quantity,
  evidence: z.string().trim().min(3).max(1000),
});
const router = Router();
const path = "/api/purchases/:purchaseId/supplier-quality";
const read = [requireAuth, requireBusinessContext(), requireLocationAccess(), requirePermission("purchases.view")] as const;

router.get(path, ...read, async (req, res) => {
  try {
    const parsed = id.safeParse(req.params.purchaseId);
    const page = z.coerce.number().int().min(1).max(10000).default(1).safeParse(req.query.page);
    if (!parsed.success || !page.success) throw new BadRequestError("Invalid purchase or page.");
    const businessId = getBusinessId(req);
    const locationId = getLocationId(req);
    const data = await db.transaction(async (tx) => {
      const [purchase] = await tx.select({ supplierId: purchases.supplierId, locationId: purchases.locationId })
        .from(purchases).where(and(eq(purchases.businessId, businessId), eq(purchases.id, parsed.data)));
      if (!purchase?.supplierId || (purchase.locationId !== null && purchase.locationId !== locationId)) {
        throw new NotFoundError("Supplier purchase not found at this location.");
      }
      const { rows } = await tx.execute(sql`
        SELECT r.id, r.purchase_item_id AS "purchaseItemId", r.variant_id AS "variantId",
          r.created_at AS "receivedAt", r.delivered_quantity::float8 AS "deliveredQuantity",
          r.accepted_quantity::float8 AS "acceptedQuantity", r.rejected_quantity::float8 AS "rejectedQuantity",
          r.rejection_category AS "rejectionCategory", r.rejection_reason AS "rejectionReason",
          CASE WHEN review.id IS NOT NULL THEN jsonb_build_object(
            'revision', review.revision, 'inspectedQuantity', review.inspected_quantity, 'supplierDefects', review.supplier_defects,
            'otherDefects', review.other_defects, 'unattributedDefects', review.unattributed_defects,
            'evidence', review.evidence, 'verifiedAt', review.verified_at
          ) END AS review
        FROM purchase_receiving_records r
        LEFT JOIN LATERAL (
          SELECT q.* FROM supplier_quality_reviews q WHERE q.business_id=r.business_id AND q.receipt_id=r.id
          ORDER BY q.revision DESC LIMIT 1
        ) review ON true
        WHERE r.business_id=${businessId} AND r.location_id=${locationId} AND r.purchase_id=${parsed.data}
          AND r.delivered_quantity > 0 AND r.delivered_quantity < 'Infinity'::numeric
        ORDER BY r.created_at DESC, r.id DESC LIMIT 21 OFFSET ${(page.data - 1) * 20}
      `);
      return { receipts: rows.slice(0, 20), hasNextPage: rows.length > 20 };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    res.set("Cache-Control", "private, no-store").json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load receipt inspections.");
  }
});

router.post(`${path}/:receiptId`, ...read, requireFullAccess, requirePermission("purchases.edit"), async (req, res) => {
  try {
    const purchaseId = id.safeParse(req.params.purchaseId);
    const receiptId = id.safeParse(req.params.receiptId);
    const parsed = verification.safeParse(req.body);
    if (!purchaseId.success || !receiptId.success || !parsed.success) {
      throw new BadRequestError("Enter valid inspection quantities and supporting evidence.");
    }
    const { expectedRevision, ...input } = parsed.data;
    const businessId = getBusinessId(req);
    const locationId = getLocationId(req);
    const actorUserId = req.user!.id;
    const data = await db.transaction(async (tx) => {
      const [receipt] = await tx.select({ delivered: receipts.deliveredQuantity, purchaseItemId: receipts.purchaseItemId })
        .from(receipts)
        .innerJoin(purchases, and(eq(purchases.id, receipts.purchaseId), eq(purchases.businessId, receipts.businessId),
          eq(purchases.locationId, locationId), sql`${purchases.supplierId} IS NOT NULL`))
        .where(and(eq(receipts.businessId, businessId), eq(receipts.locationId, locationId),
          eq(receipts.id, receiptId.data), eq(receipts.purchaseId, purchaseId.data)))
        .for("update", { of: receipts });
      if (!receipt) throw new NotFoundError("Supplier receipt not found at this location.");
      const millis = (value: number) => Math.round(value * 1000);
      if (millis(input.inspectedQuantity) > millis(receipt.delivered) ||
          millis(input.supplierDefects) + millis(input.otherDefects) + millis(input.unattributedDefects) > millis(input.inspectedQuantity)) {
        throw new BadRequestError("Defects cannot exceed inspected units, and inspected units cannot exceed the delivery.");
      }
      const [latest] = await tx.select().from(reviews).where(and(eq(reviews.businessId, businessId), eq(reviews.receiptId, receiptId.data)))
        .orderBy(sql`${reviews.revision} desc`).limit(1);
      if (expectedRevision !== (latest?.revision ?? 0)) {
        if (latest && latest.revision === expectedRevision + 1 && latest.verifiedBy === actorUserId &&
            latest.evidence === input.evidence && latest.inspectedQuantity === input.inspectedQuantity &&
            latest.supplierDefects === input.supplierDefects && latest.otherDefects === input.otherDefects &&
            latest.unattributedDefects === input.unattributedDefects) {
          return { review: latest, replayed: true };
        }
        throw new ConflictError("This inspection changed. Reload the receipt before correcting it.");
      }
      const [review] = await tx.insert(reviews).values({ ...input, businessId, receiptId: receiptId.data,
        purchaseItemId: receipt.purchaseItemId, verifiedBy: actorUserId, revision: expectedRevision + 1 }).returning();
      await recordAuditInTx(tx, { businessId, locationId, actorUserId, entityType: "purchase_receipt", entityId: receiptId.data,
        action: "supplier.quality.verified", metadata: { purchaseId: purchaseId.data, revision: review!.revision } });
      return { review, replayed: false };
    });
    res.status(data.replayed ? 200 : 201).json({ success: true, data: data.review });
  } catch (error) {
    sendSafeError(res, error, "Unable to verify receipt quality.");
  }
});

export default router;
