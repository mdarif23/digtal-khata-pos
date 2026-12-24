import { lockCounterMode } from "../businesses/checkoutAccess.js";
import { and, asc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { heldSales } from "../../db/schema/heldSales.js";
import { users } from "../../db/schema/users.js";
import { env } from "../../config/env.js";
import { NotFoundError } from "../../utils/handleError.js";
import { recordAuditInTx } from "../../services/audit.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import type { DbTransaction } from "../purchases/purchase.types.js";

/**
 * Shared held sales (Module 1: cross-register holds, Module 11: concurrent
 * registers). Holds are scoped to business+location; any cashier with
 * pos.create_sale there can retrieve or discard them. Expired holds are
 * cleaned lazily on list and by the scheduler sweep.
 */

export interface HeldSaleItem {
  variantId: number;
  /** ENTERED quantity — in the line's selling unit (base when no UOM). */
  quantity: number;
  discount?: { type: "percentage" | "fixed"; value: number } | null;
  serialNumbers?: string[];
  nativeOnly?: boolean;
  batchId?: number;
  priceOverride?: {unitPrice:number;reason:string};
  productName: string;
  /** UOM (migration 0062): packaging unit + entered qty; re-resolved at
   * resume (factor/price are never trusted from the hold). */
  uomConversionId?: number | null;
  enteredQuantity?: number | null;
}

function ttlMs(): number | null {
  const hours = env.heldSalesTtlHours;
  if (hours === null || hours <= 0) return null;
  return hours * 60 * 60 * 1000;
}

/** Deletes expired holds; returns how many were removed. */
export async function expireHeldSales(
  tx: DbTransaction | typeof db = db,
): Promise<number> {
  const deleted = await tx
    .delete(heldSales)
    .where(lt(heldSales.expiresAt, new Date()))
    .returning({ id: heldSales.id });
  return deleted.length;
}

export async function createHeldSale(input: {
  businessId: number;
  locationId: number;
  actorUserId: number;
  name: string;
  items: HeldSaleItem[];
  note?: string | null;
}, transaction?: DbTransaction): Promise<{ id: number; name: string }> {
  if (input.items.length === 0) {
    throw new NotFoundError("A held sale requires at least one item.");
  }
  const ttl = ttlMs();
  const save = async (tx: DbTransaction) => {
    await lockCounterMode(tx,input.businessId);
    const [created] = await tx
      .insert(heldSales)
      .values({
        businessId: input.businessId,
        locationId: input.locationId,
        heldByUserId: input.actorUserId,
        name: input.name,
        items: input.items,
        note: input.note ?? null,
        expiresAt: ttl !== null ? new Date(Date.now() + ttl) : null,
      })
      .returning({ id: heldSales.id, name: heldSales.name });
    if (!created) throw new NotFoundError("Could not hold the sale.");
    await recordAuditInTx(tx, {
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      action: "sale.held",
      entityType: "held_sale",
      entityId: created.id,
      metadata: {
        name: created.name,
        itemCount: input.items.length,
        locationId: input.locationId,
      },
    });
    return created;
  };
  // A caller owning the transaction publishes only after its commit.
  if (transaction) return save(transaction);
  const created = await db.transaction(save);
  publishRealtime(input.businessId, input.locationId, {
    kind: "held_sales.changed",
    locationId: input.locationId,
  });
  return created;
}

export async function listHeldSales(businessId: number, locationId: number) {
  // Lazy expiry: expired rows are removed whenever the list is read, so the
  // TTL holds even if the scheduler sweep is disabled.
  await expireHeldSales();
  const rows = await db
    .select({
      id: heldSales.id,
      name: heldSales.name,
      items: heldSales.items,
      note: heldSales.note,
      createdAt: heldSales.createdAt,
      expiresAt: heldSales.expiresAt,
      heldByName: users.fullName,
    })
    .from(heldSales)
    .innerJoin(users, eq(users.id, heldSales.heldByUserId))
    .where(
      and(
        eq(heldSales.businessId, businessId),
        eq(heldSales.locationId, locationId),
        // Older web tills cannot restore native overrides or stock selections.
        sql`${heldSales.items}->0->>'nativeOnly' IS DISTINCT FROM 'true'`,
      ),
    )
    .orderBy(asc(heldSales.createdAt));
  return rows.map((row) => ({
    ...row,
    itemCount: row.items.length,
  }));
}

export async function deleteHeldSale(
  businessId: number,
  locationId: number,
  id: number,
  actorUserId: number | null,
  transaction?: DbTransaction,
): Promise<{ deleted: boolean }> {
  const remove = async (tx: DbTransaction) => {
    const [deleted] = await tx
      .delete(heldSales)
      .where(
        and(
          eq(heldSales.id, id),
          transaction ? undefined : sql`${heldSales.items}->0->>'nativeOnly' IS DISTINCT FROM 'true'`,
          or(isNull(heldSales.expiresAt), gt(heldSales.expiresAt, new Date())),
          eq(heldSales.businessId, businessId),
          eq(heldSales.locationId, locationId),
        ),
      )
      .returning({ id: heldSales.id });
    if (!deleted) return { deleted: false };
    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "sale.hold_discarded",
      entityType: "held_sale",
      entityId: id,
      metadata: {},
    });
    return { deleted: true };
  };
  if (transaction) return remove(transaction);
  const result = await db.transaction(remove);
  if (!result.deleted) return result;
  publishRealtime(businessId, locationId, {
    kind: "held_sales.changed",
    locationId,
  });
  return { deleted: true };
}
