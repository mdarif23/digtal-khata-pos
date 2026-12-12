import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { inventoryBatchReviews } from "../../db/schema/inventoryBatchQuality.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { reportLocationFilter, type ReportLocationScope } from "../../utils/reportLocationScope.js";
import { businessExpiryDateSql } from "./batchExpiry.js";

const reason = z.string().trim().min(3).max(500);
export const reviewInput = z.union([
  z.strictObject({ kind: z.literal("claim"), dueOn: z.iso.date(), quantity: z.number().positive().max(1e9), reason }),
  z.strictObject({ kind: z.enum(["withdraw","close"]), reason }),
  z.strictObject({ kind: z.enum(["contact","acknowledge","unreachable"]), saleId: z.number().int().positive(), reason }),
]);

// An administrative closure never makes a recalled unit sellable, including a later customer return.
async function exposure(client: DbLike, business: number, lot: number) {
  const { rows } = await client.execute<{ saleId: number; state: string; invoice: string; name: string | null; quantity: number }>(sql`
    SELECT s.id AS "saleId",s.invoice_number AS invoice,c.name,c.phone,SUM(a.quantity)::float8 AS quantity,
      COALESCE((SELECT r.kind FROM inventory_batch_reviews r WHERE r.business_id=s.business_id
        AND r.lot_id=${lot} AND r.sale_id=s.id ORDER BY r.id DESC LIMIT 1),'pending') AS state
    FROM inventory_batches b JOIN sale_item_batch_consumptions a ON a.batch_id=b.id AND a.business_id=b.business_id
    JOIN sales s ON s.id=a.sale_id AND s.business_id=a.business_id AND s.location_id=b.location_id
    LEFT JOIN customers c ON c.id=s.customer_id AND c.business_id=s.business_id
    WHERE b.business_id=${business} AND b.manufacturer_lot_id=${lot} AND s.status='completed'
    GROUP BY s.id,c.name,c.phone ORDER BY s.id`);
  const [stock] = (await client.execute<{ units: number; transit: boolean; closed: boolean }>(sql`
    SELECT COALESCE(SUM(quantity_remaining),0)::float8 AS units,
      EXISTS (SELECT FROM (
        SELECT lots FROM stock_transfer_shipment_items WHERE business_id=${business} AND quantity_resolved<quantity
        UNION ALL
        SELECT lots FROM stock_transfer_exceptions WHERE business_id=${business} AND resolved_at IS NULL
        UNION ALL
        SELECT i.shipped_lots FROM stock_transfer_items i JOIN stock_transfers t ON t.business_id=i.business_id AND t.id=i.transfer_id
        WHERE i.business_id=${business} AND t.status IN ('shipped','partially_received') AND i.shipped_lots IS NOT NULL
      ) outstanding CROSS JOIN LATERAL jsonb_array_elements(outstanding.lots) part
        JOIN inventory_batches src ON src.id=(part->>'sourceBatchId')::int AND src.business_id=${business}
        WHERE src.manufacturer_lot_id=${lot}) AS transit,
      EXISTS (SELECT FROM inventory_batch_reviews WHERE business_id=${business} AND lot_id=${lot} AND kind='close') AS closed
    FROM inventory_batches WHERE business_id=${business} AND manufacturer_lot_id=${lot}`)).rows;
  return { ...stock!, sales: rows };
}

export async function batchReview(business: number, batch: number, scope: ReportLocationScope | undefined,
  recall: boolean, claims: boolean, financial: boolean, actor?: number, input?: z.infer<typeof reviewInput>) {
  return db.transaction(async tx => {
    const [target] = (await tx.execute<{ lot: number | null; location: number; supplier: number | null; qty: number; today: string }>(sql`
      SELECT r.lot_id AS lot,b.location_id AS location,p.supplier_id AS supplier,b.quantity_remaining AS qty,
        ${businessExpiryDateSql(business)}::text AS today
      FROM inventory_batches b LEFT JOIN inventory_lot_recalls r ON r.business_id=b.business_id AND r.lot_id=b.manufacturer_lot_id
      LEFT JOIN purchase_items i ON i.id=b.purchase_item_id AND i.business_id=b.business_id
      LEFT JOIN purchases p ON p.business_id=b.business_id AND p.id=i.purchase_id AND p.location_id=b.location_id
      WHERE b.business_id=${business} AND b.id=${batch} ${reportLocationFilter(sql`b.location_id`,scope)}
      ${input ? sql`FOR UPDATE OF b` : sql``}`)).rows;
    if (!target) throw new NotFoundError("Batch unavailable.");
    const lot = target.lot;
    const isClaim = input?.kind === "claim" || input?.kind === "withdraw";
    if (input && !isClaim && recall && lot) {
      await tx.execute(sql`SELECT id FROM inventory_lot_recalls WHERE business_id=${business} AND lot_id=${lot} FOR UPDATE`);
    }
    const impact = recall && lot ? await exposure(tx,business,lot) : null;
    const claim = claims && target.supplier ? (await tx.execute<{ id: number; due: string; quantity: number; credited: number; overdue: boolean }>(sql`
      WITH latest AS (SELECT * FROM inventory_batch_reviews WHERE business_id=${business} AND batch_id=${batch}
        AND kind IN ('claim','withdraw') ORDER BY id DESC LIMIT 1)
      SELECT l.id,l.due_on::text AS due,l.quantity,l.due_on<${target.today}::date AS overdue,
        COALESCE(SUM(c.quantity),0)::float8 AS credited
      FROM latest l LEFT JOIN inventory_batch_reviews c ON c.business_id=l.business_id AND c.batch_id=l.batch_id
        AND c.kind='credit' AND c.id>l.id WHERE l.kind='claim' GROUP BY l.id,l.due_on,l.quantity`)).rows[0] : null;
    if (!input) {
      const history = (await tx.execute(sql`SELECT id,kind,reason,quantity,due_on AS due,sale_id AS "saleId",return_id AS "returnId",
          CASE WHEN ${financial} THEN amount::float8 END AS amount,created_at AS at
        FROM inventory_batch_reviews WHERE business_id=${business} AND
          ((${claims} AND batch_id=${batch} AND lot_id IS NULL) OR (${recall} AND lot_id=${lot}))
        ORDER BY id DESC LIMIT 100`)).rows;
      return { impact, claim: claim ?? null, history, today: target.today, canClaim: claims && !!target.supplier };
    }
    if (!actor) throw new ConflictError("Actor required.");
    if (isClaim) {
      if (!claims || !target.supplier) throw new ConflictError("A linked supplier purchase is required.");
      const open = claim && claim.credited + 1e-8 < claim.quantity;
      if (input.kind === "claim" ? open || input.quantity > target.qty : !open)
        throw new ConflictError("Check the existing claim and physical quantity.");
    } else {
      if (!impact || impact.closed) throw new ConflictError("An open recall is required.");
      if (input.kind === "close") {
        if (impact.units > 0 || impact.transit || impact.sales.some(s => !["acknowledge","unreachable"].includes(s.state)))
          throw new ConflictError("Resolve outstanding stock, shipments and affected invoices first.");
      } else if ("saleId" in input) {
        const sale = impact.sales.find(s => s.saleId === input.saleId);
        if (!sale || !(input.kind === "contact" ? sale.state === "pending" :
          input.kind === "acknowledge" ? sale.state === "contact" : ["pending","contact"].includes(sale.state)))
          throw new ConflictError("Check the affected invoice and its current contact status.");
      }
    }
    const [record] = await tx.insert(inventoryBatchReviews).values({
      businessId: business, batchId: batch, actorUserId: actor, kind: input.kind, reason: input.reason,
      lotId: isClaim ? null : lot, saleId: "saleId" in input ? input.saleId : null,
      ...(input.kind === "claim" ? { quantity: input.quantity, dueOn: input.dueOn } : {}),
    }).returning({ id: inventoryBatchReviews.id });
    await recordAuditInTx(tx,{ businessId: business, actorUserId: actor, locationId: target.location,
      action: "inventory.batch_review_" + input.kind,entityType:"inventory_batch",entityId:batch,
      metadata: { reviewId:record!.id,...input } });
    return record!;
  });
}
