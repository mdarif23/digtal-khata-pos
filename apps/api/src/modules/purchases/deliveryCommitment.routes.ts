import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Router, type Request } from "express";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { purchaseDeliveryCommitments as commitments } from "../../db/schema/purchaseDeliveryCommitments.js";
import { purchaseItems } from "../../db/schema/purchaseItems.js";
import { purchases } from "../../db/schema/purchases.js";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { assertPurchaseLocationUnchanged, requirePurchaseLocation } from "./purchaseLocationAccess.js";

const router = Router();
const path = "/api/purchases/:id/delivery-commitments";
const read = [requireAuth, requireBusinessContext(), requireLocationAccess(), requirePermission("purchases.view")] as const;
const inputSchema = z.strictObject({
  promisedDate: z.iso.date(),
  confirmedOn: z.iso.date(),
  source: z.enum(["phone", "email", "whatsapp", "in_person", "other"]),
  revisionCause: z.enum(["supplier_delay", "buyer_requested", "agreed_change", "unknown"]).optional(),
  evidenceNote: z.string().trim().min(3).max(500),
  requestId: z.uuid(),
});

async function purchaseScope(req: Request) {
  const id = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive().max(2147483647)).safeParse(req.params.id);
  if (!id.success) throw new BadRequestError("Invalid purchase ID.");
  const businessId = getBusinessId(req);
  const purchaseId = id.data;
  const checkedLocation = await requirePurchaseLocation(req, purchaseId);
  return {
    businessId, purchaseId, checkedLocation, locationId: checkedLocation ?? getLocationId(req),
    orderFilter: and(eq(purchases.businessId, businessId), eq(purchases.id, purchaseId)),
    historyFilter: and(eq(commitments.businessId, businessId), eq(commitments.purchaseId, purchaseId)),
  };
}

router.get(path, ...read, async (req, res) => {
  try {
    const scope = await purchaseScope(req);
    const data = await db.transaction(async (tx) => {
      const [order] = await tx.select({ locationId: purchases.locationId }).from(purchases).where(scope.orderFilter);
      if (!order) throw new NotFoundError("Purchase order not found.");
      assertPurchaseLocationUnchanged(order.locationId, scope.checkedLocation);
      const [original] = await tx.select().from(commitments).where(scope.historyFilter).orderBy(asc(commitments.id)).limit(1);
      const recent = await tx.select().from(commitments).where(scope.historyFilter).orderBy(desc(commitments.id)).limit(20);
      return { original: original ?? null, recent };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    res.set("Cache-Control", "private, no-store").json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load delivery commitments.");
  }
});

router.post(path, ...read, requireFullAccess, requirePermission("purchases.edit"), async (req, res) => {
  try {
    const parsed = inputSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter a promised delivery date, confirmation date, source, and evidence note.");
    const input = parsed.data;
    const { businessId, purchaseId, checkedLocation, locationId, orderFilter, historyFilter } = await purchaseScope(req);
    const data = await db.transaction(async (tx) => {
      const [order] = await tx.select({ supplierId: purchases.supplierId, locationId: purchases.locationId,
        purchaseRevision: purchases.purchaseRevision, today: sql<string>`(now() AT TIME ZONE ${businesses.timezone})::date::text` })
        .from(purchases).innerJoin(businesses, eq(businesses.id, purchases.businessId))
        .where(orderFilter).for("update", { of: purchases });
      if (!order) throw new NotFoundError("Purchase order not found.");
      if (order.locationId !== locationId) assertPurchaseLocationUnchanged(order.locationId, checkedLocation);
      const [existing] = await tx.select().from(commitments).where(and(historyFilter, eq(commitments.requestId, input.requestId)));
      if (existing) {
        if (existing.promisedDate !== input.promisedDate || existing.confirmedOn !== input.confirmedOn ||
            existing.source !== input.source || existing.evidenceNote !== input.evidenceNote ||
            (input.revisionCause !== undefined && existing.revisionCause !== input.revisionCause)) {
          throw new ConflictError("This request was already used to record a different commitment.");
        }
        return { commitment: existing, replayed: true };
      }
      if (order.supplierId === null) throw new BadRequestError("Assign a supplier before recording a delivery commitment.");
      if (input.confirmedOn > order.today) throw new BadRequestError("Confirmation date cannot be in the future.");
      const [latest] = await tx.select({ confirmedOn: commitments.confirmedOn }).from(commitments)
        .where(historyFilter).orderBy(desc(commitments.id)).limit(1);
      if (latest && input.confirmedOn < latest.confirmedOn) {
        throw new BadRequestError("A revision cannot be confirmed before the previous commitment.");
      }
      if (!latest && input.revisionCause) throw new BadRequestError("A revision cause applies only to a revised commitment.");
      const orderedLines = await tx.select({ purchaseItemId: purchaseItems.id, variantId: purchaseItems.variantId,
        orderedBaseQuantity: purchaseItems.quantity }).from(purchaseItems)
        .where(and(eq(purchaseItems.businessId, businessId), eq(purchaseItems.purchaseId, purchaseId)))
        .orderBy(asc(purchaseItems.id));
      if (!orderedLines.length) throw new BadRequestError("This purchase order has no lines.");
      const [commitment] = await tx.insert(commitments).values({
        ...input, revisionCause: latest ? input.revisionCause ?? "unknown" : null,
        businessId, purchaseId, supplierId: order.supplierId, locationId,
        purchaseRevision: order.purchaseRevision, orderedLines, recordedBy: req.user!.id,
      }).returning();
      await tx.update(purchases).set({
        locationId, expectedDeliveryDate: input.promisedDate, updatedAt: new Date(),
      }).where(orderFilter);
      await recordAuditInTx(tx, {
        businessId, locationId, actorUserId: req.user!.id, action: "purchase.delivery_commitment.recorded",
        entityType: "purchase", entityId: purchaseId,
        metadata: { commitmentId: commitment!.id, promisedDate: input.promisedDate, purchaseRevision: order.purchaseRevision },
      });
      return { commitment, replayed: false };
    });
    res.status(data.replayed ? 200 : 201).json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to record delivery commitment.");
  }
});

export default router;
