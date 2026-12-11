import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { sales } from "../../db/schema/sales.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { formatMinor } from "../../utils/money.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { resolveCommissionAttribution, type CommissionAttribution, type CommissionShare } from "./commission.attribution.js";
import { minor, ratio } from "./commission.calculations.js";
import { calculateCommissionsForSaleInTx } from "./commission.service.js";

export async function calculateOnlineCommissionInTx(
  tx: Tx, businessId: number, saleId: number, attribution: CommissionAttribution[],
) {
  if (!attribution.length) return;
  const [invoice] = await tx.select({ total: sales.finalTotal, vat: sales.vat, deliveryFee: sales.deliveryFee })
    .from(sales).where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)));
  if (!invoice) return;
  const revenue = minor(invoice.total ?? 0) - minor(invoice.vat ?? 0) - minor(invoice.deliveryFee ?? 0);
  if (revenue <= 0n) return;
  const lines = await tx.select({ id: saleItems.id, amount: saleItems.lineTotal }).from(saleItems)
    .where(and(eq(saleItems.businessId, businessId), eq(saleItems.saleId, saleId))).orderBy(saleItems.id);
  const weight = lines.reduce((sum, row) => sum + minor(row.amount), 0n);
  if (weight <= 0n || lines.some((row) => row.amount < 0)) return;
  let cumulative = 0n;
  let allocated = 0n;
  const values = lines.map((row) => {
    cumulative += minor(row.amount);
    const next = ratio(revenue * cumulative, weight);
    const value = sql`(${row.id}::int, ${formatMinor(next - allocated)}::numeric)`;
    allocated = next;
    return value;
  });
  await tx.execute(sql`
    UPDATE sale_items AS item SET commission_revenue = basis.amount
    FROM (VALUES ${sql.join(values, sql`, `)}) AS basis(id, amount)
    WHERE item.id = basis.id AND item.business_id = ${businessId} AND item.sale_id = ${saleId}
  `);
  await calculateCommissionsForSaleInTx(tx, { businessId, saleId, commissionAttribution: attribution });
}

export function onlineCommissionOrder(businessId: number, saleId: number) {
  return and(eq(sales.id, saleId), eq(sales.businessId, businessId),
    sql`${sales.channel} IN ('custom_storefront', 'woocommerce')`);
}

export function setOnlineCommissionAttribution(
  businessId: number, saleId: number, actorUserId: number, allowedLocations: readonly number[] | null,
  shares: CommissionShare[],
) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(sales).where(onlineCommissionOrder(businessId, saleId)).for("update");
    if (!order) throw new NotFoundError("Online order not found.");
    assertLocationInScope(order.locationId, allowedLocations);
    if (order.locationId === null || (order.status !== "pending" && order.status !== "completed")
      || order.commissionCalculatedAt !== null || ["delivered", "picked_up", "partially_returned", "returned", "return_requested"].includes(order.fulfillmentStatus)) {
      throw new ConflictError("This order is past the commission attribution window.");
    }
    const [refund] = await tx.select({ id: saleRefunds.id }).from(saleRefunds)
      .where(and(eq(saleRefunds.businessId, businessId), eq(saleRefunds.saleId, saleId))).limit(1);
    if (refund) throw new ConflictError("This order already has a return.");
    const attribution = await resolveCommissionAttribution(tx, businessId, order.locationId, shares);
    const [updated] = await tx.update(sales).set({
      salespersonUserId: attribution[0]?.userId ?? null, commissionAttribution: attribution,
      salespersonAssignedAt: new Date(), salespersonAssignedBy: actorUserId,
    }).where(onlineCommissionOrder(businessId, saleId)).returning({ attribution: sales.commissionAttribution });
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: order.locationId,
      action: "commission.online_attributed", entityType: "sale", entityId: saleId,
      beforeState: { attribution: order.commissionAttribution }, afterState: { attribution },
    });
    if (order.status === "completed") await calculateOnlineCommissionInTx(tx, businessId, saleId, attribution);
    return updated;
  });
}
