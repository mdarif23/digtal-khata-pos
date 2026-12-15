import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { procurementSavingsBaselines } from "../../db/schema/procurementSavings.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { intelligencePeriod, type DateFilter, type IntelligenceScope } from "./procurementIntelligence.dashboard.js";

const methodology = "matched_single_line_receipts_v1";
type ActorScope = IntelligenceScope & { actorUserId: number };
type Approval = {
  purchaseId: number; sourceItemId: number; baselineAmount: string; plannedAmount: string;
  category: typeof procurementSavingsBaselines.$inferInsert.category;
  reason: string;
};
type ActualLine = {
  purchaseId: number; itemId: number; supplierId: number; supplierName: string; variantId: number; variantName: string;
  quantity: string; currency: string; orderNumber: string; amount: string | null; plannedAmount: string;
  state: "verified" | "waiting_receipts" | "landed_pending" | "landed_mismatch" | "adjusted_quantity" | "receipt_mismatch";
  receiptCount: number; beforeReceiving: boolean; receivedOn: string | null; landedDocumentId: number | null;
};

function actualLineFacts(scope: IntelligenceScope, predicate: SQL) {
  const { businessId, locationId } = scope;
  return sql`
    lines AS (
      SELECT p.id AS purchase_id,i.id AS item_id,p.supplier_id,s.name AS supplier_name,
        i.variant_id,product.name AS variant_name,p.currency,p.purchase_order_number AS order_number,
        p.status,p.created_at,p.shipping_cost,i.quantity,i.received_quantity,i.delivered_quantity,i.cancelled_quantity,
        i.discount + p.discount AS discount, biz.timezone,
        ROUND(COALESCE(i.entered_unit_price*i.entered_quantity,i.unit_cost*i.quantity)-i.discount-p.discount+p.shipping_cost,2) AS planned
      FROM purchases p JOIN purchase_items i ON i.purchase_id=p.id AND i.business_id=p.business_id
      JOIN suppliers s ON s.id=p.supplier_id AND s.business_id=p.business_id
      JOIN product_variants v ON v.id=i.variant_id AND v.business_id=i.business_id
      JOIN products product ON product.id=v.product_id AND product.business_id=v.business_id
      JOIN businesses biz ON biz.id=p.business_id
      WHERE p.business_id=${businessId} AND p.location_id=${locationId} AND p.currency=biz.currency
        AND (${predicate})
        AND NOT EXISTS(SELECT 1 FROM purchase_items other WHERE other.business_id=i.business_id AND other.purchase_id=p.id AND other.id<>i.id)
    ), evidence AS (
      SELECT l.*,doc.id AS landed_document_id,receipt.count AS receipt_count,receipt.last_received,
        (l.status='ordered' AND receipt.count=0 AND l.received_quantity=0 AND l.delivered_quantity=0 AND l.cancelled_quantity=0 AND NOT returned.present
          AND NOT EXISTS (SELECT 1 FROM inventory_batches b WHERE b.business_id=${businessId} AND b.purchase_item_id=l.item_id)) AS before_receiving,
        CASE
          WHEN l.cancelled_quantity<>0 OR returned.present THEN 'adjusted_quantity'
          WHEN l.status<>'received' OR l.received_quantity<l.quantity THEN 'waiting_receipts'
          WHEN l.received_quantity<>l.quantity THEN 'adjusted_quantity'
          WHEN receipt.quantity IS DISTINCT FROM l.quantity OR NOT COALESCE(receipt.reconciled,false)
            OR receipt.merchandise<l.discount THEN 'receipt_mismatch'
          WHEN (doc.id IS NULL AND receipt.landed<>0)
            OR (doc.id IS NOT NULL AND (doc.status NOT IN ('posted','adjusted') OR doc.pending_allocation_amount<>0 OR doc.currency<>l.currency))
            OR (l.shipping_cost>0 AND NOT EXISTS (
              SELECT 1 FROM landed_cost_expenses e WHERE e.business_id=${businessId} AND e.landed_cost_id=doc.id
                AND e.source_type='purchase' AND e.source_key='shipping_cost' AND e.amount=l.shipping_cost AND e.is_capitalizable
            )) THEN 'landed_pending'
          WHEN doc.id IS NOT NULL AND ROUND(receipt.landed,2) IS DISTINCT FROM doc.total_allocated_amount THEN 'landed_mismatch'
          ELSE 'verified'
        END AS state,
        ROUND(receipt.merchandise-l.discount+receipt.landed,2) AS actual
      FROM lines l
      LEFT JOIN landed_costs doc ON doc.business_id=${businessId} AND doc.location_id=${locationId} AND doc.purchase_id=l.purchase_id
      CROSS JOIN LATERAL (
        SELECT COUNT(*)::int AS count,SUM(r.accepted_quantity) AS quantity,
          SUM(ROUND(r.accepted_quantity*r.unit_cost,2)) AS merchandise,
          SUM(COALESCE(b.additional,0)) AS landed,
          MAX(r.created_at) FILTER(WHERE r.accepted_quantity>0) AS last_received,
          BOOL_AND(r.variant_id=l.variant_id AND r.currency IS NOT DISTINCT FROM l.currency
            AND (r.accepted_quantity=0 OR COALESCE(b.quantity=r.accepted_quantity,false))
            AND (r.accepted_quantity=0 OR COALESCE(b.valid,false)) AND r.unit_cost>=0 AND r.unit_cost<'Infinity'::numeric) AS reconciled
        FROM purchase_receiving_records r
        LEFT JOIN LATERAL (
          SELECT SUM(ib.quantity_received::numeric) AS quantity,
            SUM(ib.quantity_received::numeric*ib.additional_cost_per_unit) AS additional,
            BOOL_AND(ib.quantity_received>0 AND ib.quantity_received<'Infinity'::float8
              AND COALESCE(ib.additional_cost_per_unit,0)>=0 AND COALESCE(ib.additional_cost_per_unit,0)<'Infinity'::numeric
              AND ib.purchase_price=r.unit_cost) AS valid
          FROM inventory_batches ib WHERE ib.business_id=r.business_id AND ib.location_id=r.location_id
            AND ib.receiving_record_id=r.id AND ib.purchase_item_id=r.purchase_item_id AND ib.variant_id=r.variant_id
        ) b ON true
        WHERE r.business_id=${businessId} AND r.location_id=${locationId}
          AND r.purchase_id=l.purchase_id AND r.purchase_item_id=l.item_id
      ) receipt
      CROSS JOIN LATERAL (
        SELECT EXISTS(SELECT 1 FROM purchase_return_items ri JOIN purchase_returns pr
          ON pr.id=ri.purchase_return_id AND pr.business_id=ri.business_id
          WHERE ri.business_id=${businessId} AND ri.purchase_item_id=l.item_id AND pr.purchase_id=l.purchase_id AND pr.status='completed') AS present
      ) returned
    )
  `;
}

const actualLineColumns = sql`
  purchase_id AS "purchaseId",item_id AS "itemId",supplier_id AS "supplierId",supplier_name AS "supplierName",
  variant_id AS "variantId",variant_name AS "variantName",quantity::text,currency,order_number AS "orderNumber",
  CASE WHEN state='verified' THEN actual::text END AS amount,planned::text AS "plannedAmount",state,receipt_count AS "receiptCount",before_receiving AS "beforeReceiving",
  (last_received AT TIME ZONE timezone)::date::text AS "receivedOn",landed_document_id AS "landedDocumentId"
`;

async function targetLine(tx: DbLike, scope: IntelligenceScope, purchaseId: number) {
  const { rows: [row] } = await tx.execute<ActualLine>(sql`
    WITH ${actualLineFacts(scope, sql`p.id=${purchaseId}`)}
    SELECT ${actualLineColumns} FROM evidence
  `);
  if (!row) throw new NotFoundError("A single-line supplier order in the current branch and currency is required.");
  return row;
}

async function baselineOptions(tx: DbLike, scope: IntelligenceScope, target: ActualLine) {
  const { rows } = await tx.execute<ActualLine>(sql`
    WITH ${actualLineFacts(scope, sql`i.variant_id=${target.variantId} AND i.quantity=${target.quantity}::numeric
      AND p.status='received' AND p.id<>${target.purchaseId}
      AND p.created_at >= statement_timestamp() AT TIME ZONE 'UTC' - INTERVAL '365 days'`)},
    latest AS (
      SELECT DISTINCT ON(supplier_id) e.* FROM evidence e
      JOIN purchases target ON target.id=${target.purchaseId} AND target.business_id=${scope.businessId} AND target.location_id=${scope.locationId}
      WHERE e.state='verified' AND e.actual>=0 AND e.last_received < target.created_at AT TIME ZONE 'UTC'
      ORDER BY supplier_id,last_received DESC,item_id DESC
    )
    SELECT ${actualLineColumns} FROM latest ORDER BY last_received DESC,item_id DESC LIMIT 30
  `);
  return rows;
}

export async function savingsBaselineOptions(scope: IntelligenceScope, purchaseId: number) {
  return db.transaction(async (tx) => {
    const target = await targetLine(tx, scope, purchaseId);
    const [existing] = await tx.select({ id: procurementSavingsBaselines.id }).from(procurementSavingsBaselines)
      .where(and(eq(procurementSavingsBaselines.businessId, scope.businessId), eq(procurementSavingsBaselines.locationId, scope.locationId),
        eq(procurementSavingsBaselines.purchaseItemId, target.itemId)));
    const eligible = !existing && target.beforeReceiving;
    return { target, eligible, existingId: existing?.id ?? null, options: eligible ? await baselineOptions(tx, scope, target) : [] };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export const approveSavingsBaseline = (scope: ActorScope, input: Approval) => db.transaction(async (tx) => {
  const { rows: [locked] } = await tx.execute<{ status: string }>(sql`
    SELECT status FROM purchases WHERE id=${input.purchaseId} AND business_id=${scope.businessId}
      AND location_id=${scope.locationId} FOR UPDATE
  `);
  if (!locked) throw new NotFoundError("Purchase order not found in this branch.");
  const target = await targetLine(tx, scope, input.purchaseId);
  const [existing] = await tx.select().from(procurementSavingsBaselines)
    .where(and(eq(procurementSavingsBaselines.businessId, scope.businessId), eq(procurementSavingsBaselines.locationId, scope.locationId),
      eq(procurementSavingsBaselines.purchaseItemId, target.itemId)));
  if (existing) {
    if (existing.baselinePurchaseItemId === input.sourceItemId && existing.category === input.category &&
      existing.baselineAmount === input.baselineAmount && existing.plannedAmount === input.plannedAmount && existing.reason === input.reason) {
      return { id: existing.id, replayed: true };
    }
    throw new ConflictError("This order already has an approved baseline.");
  }
  if (!target.beforeReceiving) {
    throw new ConflictError("Approve the baseline before any receiving or quantity adjustment.");
  }
  const reference = (await baselineOptions(tx, scope, target))
    .find((candidate) => candidate.itemId === input.sourceItemId);
  if (!reference || reference.amount !== input.baselineAmount || target.plannedAmount !== input.plannedAmount) {
    throw new ConflictError("Comparable cost evidence changed. Review the baseline again.");
  }
  if (BigInt(input.baselineAmount.replace(".", "")) <= BigInt(input.plannedAmount.replace(".", ""))) {
    throw new BadRequestError("The approved baseline must exceed the planned procurement cost.");
  }
  if (input.category === "supplier_switch" && reference.supplierId === target.supplierId) {
    throw new BadRequestError("A supplier switch requires different suppliers.");
  }
  const [row] = await tx.insert(procurementSavingsBaselines).values({
    businessId: scope.businessId, locationId: scope.locationId, purchaseId: target.purchaseId,
    purchaseItemId: target.itemId, baselinePurchaseItemId: reference.itemId, baselineSupplierId: reference.supplierId,
    supplierId: target.supplierId, variantId: target.variantId, quantity: target.quantity, currency: target.currency,
    baselineAmount: input.baselineAmount, plannedAmount: input.plannedAmount, category: input.category, methodology,
    reason: input.reason, approvedBy: scope.actorUserId,
    evidence: {
      sourceOrder: reference.orderNumber, targetOrder: target.orderNumber,
      sourceSupplierName: reference.supplierName, targetSupplierName: target.supplierName, variantName: target.variantName,
      sourceReceivedOn: reference.receivedOn!, sourceLandedDocumentId: reference.landedDocumentId,
    },
  }).returning({ id: procurementSavingsBaselines.id });
  await recordAuditInTx(tx, { ...scope, action: "procurement_savings.approved", entityType: "procurement_savings", entityId: row!.id,
    metadata: { purchaseId: target.purchaseId, sourceItemId: reference.itemId, baselineAmount: input.baselineAmount, category: input.category } });
  return { id: row!.id, replayed: false };
});

export type SavingsFilter = DateFilter & {
  page: number; limit: number; status?: "realized" | "pending" | "review" | undefined; supplierId?: number | undefined;
};

export const readSavingsReport = (scope: IntelligenceScope, filter: SavingsFilter) => db.transaction(async (tx) => {
  const period = await intelligencePeriod(tx, scope, filter);
  const { businessId, locationId } = scope;
  const facts = sql`
    WITH approved AS (
      SELECT s.* FROM procurement_savings_baselines s JOIN businesses b ON b.id=s.business_id
      WHERE s.business_id=${businessId} AND s.location_id=${locationId} AND s.currency=${period.currency}
        AND s.approved_at >= (${period.from}::date::timestamp AT TIME ZONE b.timezone)
        AND s.approved_at < LEAST(statement_timestamp(),(${period.to}::date+1)::timestamp AT TIME ZONE b.timezone)
        ${filter.supplierId === undefined ? sql`` : sql`AND s.supplier_id=${filter.supplierId}`}
    ),
    ${actualLineFacts(scope, sql`i.id IN (SELECT purchase_item_id FROM approved)`)},
    report AS (
      SELECT a.*,CASE WHEN e.item_id IS NULL THEN 'missing_or_changed_order' ELSE e.state END AS state,
        CASE WHEN e.state='verified' THEN e.actual END AS actual_amount,
        CASE WHEN e.state='verified' THEN a.baseline_amount-e.actual END AS realized,
        a.baseline_amount-a.planned_amount AS approved_savings,
        CASE WHEN e.state='verified' THEN 'realized'
             WHEN e.state IN ('waiting_receipts','landed_pending') THEN 'pending' ELSE 'review' END AS status
      FROM approved a LEFT JOIN evidence e ON e.item_id=a.purchase_item_id AND e.purchase_id=a.purchase_id
        AND e.supplier_id=a.supplier_id AND e.variant_id=a.variant_id AND e.currency=a.currency AND e.quantity=a.quantity
    ), filtered AS (
      SELECT * FROM report ${filter.status === undefined ? sql`` : sql`WHERE status=${filter.status}`}
    )
  `;
  const { rows: [summary] } = await tx.execute<{ total: number; realized: string; approved: string; realizedLines: number }>(sql`
    ${facts}
    SELECT COUNT(*)::int AS total,COALESCE(SUM(realized),0)::text AS realized,
      COALESCE(SUM(approved_savings),0)::text AS approved,COUNT(realized)::int AS "realizedLines"
    FROM filtered
  `);
  const { rows } = await tx.execute<{
    id: number; purchaseId: number; purchaseItemId: number; supplierId: number; baselineSupplierId: number;
    baselinePurchaseItemId: number; variantId: number; quantity: string; approvedAt: string; category: string;
    currency: string; status: string; state: string; methodology: string; evidence: typeof procurementSavingsBaselines.$inferSelect.evidence;
    baseline: string; planned: string; approvedSavings: string; actual: string | null; realized: string | null;
  }>(sql`
    ${facts}
    SELECT id,purchase_id AS "purchaseId",purchase_item_id AS "purchaseItemId",supplier_id AS "supplierId",
      baseline_supplier_id AS "baselineSupplierId",baseline_purchase_item_id AS "baselinePurchaseItemId",variant_id AS "variantId",
      quantity::text,currency,category,status,state,evidence,methodology,approved_at AS "approvedAt",
      baseline_amount::text AS baseline,planned_amount::text AS planned,approved_savings::text AS "approvedSavings",
      actual_amount::text AS actual,realized::text
    FROM filtered ORDER BY approved_at DESC,id DESC LIMIT ${filter.limit} OFFSET ${(filter.page - 1)*filter.limit}
  `);
  return { period, summary: summary!, rows, page: filter.page, limit: filter.limit };
}, { isolationLevel: "repeatable read", accessMode: "read only" });
