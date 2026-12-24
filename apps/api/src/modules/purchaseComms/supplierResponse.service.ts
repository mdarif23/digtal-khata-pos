import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { purchaseSupplierResponses } from "../../db/schema/purchaseCommunication.js";
import { purchases } from "../../db/schema/purchases.js";
import { users } from "../../db/schema/users.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import type { SupplierResponseInput } from "./communication.schema.js";

/**
 * Manual supplier response tracking (Phase P5). A supplier response is a
 * SEPARATE status concept from the purchase lifecycle (owner decision):
 * recording one writes ONLY the response history and the current-status
 * columns — receiving, stock, payments, supplier ledger and the purchase
 * status are never touched. Supplier acceptance must not mark goods
 * received; a rejection must not delete or cancel anything.
 *
 * `purchases.supplier_response_status` is the denormalized CURRENT status
 * (list filtering) written in the SAME transaction as the append-only
 * history row; the latest response always wins.
 */

export interface RecordedSupplierResponse {
  id: number;
  purchaseId: number;
  responseStatus: string;
  notes: string | null;
  respondedAt: Date | null;
  createdAt: Date;
}

export interface SupplierResponseRow {
  id: number;
  responseStatus: string;
  notes: string | null;
  respondedAt: Date | null;
  createdAt: Date;
  actorName: string | null;
}

async function getOwnedPurchase(businessId: number, purchaseId: number) {
  const [purchase] = await db
    .select({
      id: purchases.id,
      supplierId: purchases.supplierId,
      status: purchases.status,
      purchaseOrderNumber: purchases.purchaseOrderNumber,
    })
    .from(purchases)
    .where(and(eq(purchases.id, purchaseId), eq(purchases.businessId, businessId)))
    .limit(1);
  if (!purchase) {
    throw new NotFoundError("Purchase order not found.");
  }
  return purchase;
}

/**
 * POST .../supplier-response — records the supplier's response and moves
 * the purchase's current response status in one transaction.
 */
export async function recordSupplierResponse(
  businessId: number,
  purchaseId: number,
  userId: number,
  input: SupplierResponseInput,
): Promise<RecordedSupplierResponse> {
  const purchase = await getOwnedPurchase(businessId, purchaseId);
  if (purchase.supplierId === null) {
    throw new BadRequestError(
      "This purchase has no supplier — there is no one to record a response from.",
    );
  }

  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(purchaseSupplierResponses)
      .values({
        businessId,
        purchaseId,
        responseStatus: input.responseStatus,
        notes: input.notes ?? null,
        respondedAt: input.respondedAt ?? null,
        createdByUserId: userId,
      })
      .returning();
    await tx
      .update(purchases)
      .set({
        supplierResponseStatus: input.responseStatus,
        supplierResponseAt: input.respondedAt ?? new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(eq(purchases.id, purchaseId), eq(purchases.businessId, businessId)),
      );
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: userId,
      action: "purchase_supplier_response.recorded",
      entityType: "purchase",
      entityId: purchaseId,
      metadata: {
        responseId: row!.id,
        responseStatus: input.responseStatus,
        purchaseOrderNumber: purchase.purchaseOrderNumber,
      },
    });
    return row!;
  });
}

/** GET .../supplier-responses — bounded history (latest first). */
export async function listSupplierResponses(
  businessId: number,
  purchaseId: number,
  limit: number,
  offset: number,
): Promise<{ responses: SupplierResponseRow[]; total: number }> {
  // Uniform 404 for a foreign purchase — the scoped query alone would
  // silently return an empty list for another business's purchase.
  await getOwnedPurchase(businessId, purchaseId);
  const [responses, [countRow]] = await Promise.all([
    db
      .select({
        id: purchaseSupplierResponses.id,
        responseStatus: purchaseSupplierResponses.responseStatus,
        notes: purchaseSupplierResponses.notes,
        respondedAt: purchaseSupplierResponses.respondedAt,
        createdAt: purchaseSupplierResponses.createdAt,
        actorName: users.fullName,
      })
      .from(purchaseSupplierResponses)
      .leftJoin(users, eq(users.id, purchaseSupplierResponses.createdByUserId))
      .where(
        and(
          eq(purchaseSupplierResponses.purchaseId, purchaseId),
          eq(purchaseSupplierResponses.businessId, businessId),
        ),
      )
      .orderBy(
        desc(purchaseSupplierResponses.createdAt),
        asc(purchaseSupplierResponses.id),
      )
      .limit(limit)
      .offset(offset),
    db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(purchaseSupplierResponses)
      .where(
        and(
          eq(purchaseSupplierResponses.purchaseId, purchaseId),
          eq(purchaseSupplierResponses.businessId, businessId),
        ),
      ),
  ]);
  return { responses, total: countRow?.total ?? 0 };
}
