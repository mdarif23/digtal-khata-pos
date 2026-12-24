import { sql } from "drizzle-orm";
import { unrestrictedBatchQuantity } from "../inventory/batchAvailability.js";
import type { DbLike } from "../../services/audit.js";
import { inboundStockCte, planningLotsCte, stockAvailabilityCtes } from "../inventory/inventoryPlanningFacts.js";
import type { InboundSupply, StockLot } from "./replenishment.calculations.js";

export async function readProjectionInventory(
  client: DbLike, businessId: number, locationId: number, variantId: number, asOf: string, today: string,
) {
  return (await readProjectionInventoryBatch(client, businessId, locationId, [variantId], asOf, today)).get(variantId);
}

export async function readProjectionInventoryBatch(
  client: DbLike, businessId: number, locationId: number, variantIds: number[], asOf: string, today: string,
) {
  const variants = sql`${sql.param(variantIds)}::int[]`;
  const result = await client.execute<{
    variantId: number; onHand: number | null; onlineReserved: number; cardReserved: number; transferReserved: number; lots: StockLot[]; inbound: InboundSupply[];
    soldByWeight: boolean;
  }>(sql`
    WITH scoped_locations AS (
      SELECT id FROM locations WHERE business_id = ${businessId} AND id = ${locationId}
    ), ${stockAvailabilityCtes(businessId, asOf, today, variants)}, ${planningLotsCte(businessId, today)}, ${inboundStockCte(businessId, variants, sql`${today}`)}
    , layers AS (
      SELECT l.variant_id, jsonb_agg(jsonb_build_object('quantity', l.quantity_remaining, 'expiryDate', l.expiry_date::text,
        'usable', l.usable, 'saleUntil', l.sale_until::text,
        'batchId', b.id, 'batchNumber', b.batch_number,
        'unrestricted', ${unrestrictedBatchQuantity(businessId, sql`b.id`, sql`b.manufacturer_lot_id`, sql`b.quantity_remaining`)},
        'expiryKnown', COALESCE(b.transfer_expiry_known, b.batch_number NOT LIKE 'TRF-%' OR l.expiry_date IS NOT NULL))
        ORDER BY l.expiry_date NULLS LAST, l.id) AS lots
      FROM planning_lots l JOIN inventory_batches b ON b.id = l.id AND b.business_id = ${businessId}
      GROUP BY l.variant_id
    ), supply AS (
      SELECT variant_id, jsonb_agg(jsonb_build_object('kind', kind, 'sourceId', source_id, 'lineId', line_id,
        'quantity', quantity, 'expectedDate', expected_date::text, 'confirmed', confirmed,
        'restricted', restricted, 'supplierResponse', supplier_response_status)
        ORDER BY expected_date NULLS LAST, kind, source_id, line_id) AS inbound
      FROM inbound GROUP BY variant_id
    )
    SELECT v.id AS "variantId", st.quantity AS "onHand", COALESCE(oh.quantity, 0) AS "onlineReserved",
      COALESCE(ch.quantity, 0) AS "cardReserved", COALESCE(st.transfer_reserved, 0) AS "transferReserved", v.sold_by_weight AS "soldByWeight",
      COALESCE(layers.lots, '[]'::jsonb) AS lots, COALESCE(supply.inbound, '[]'::jsonb) AS inbound
    FROM product_variants v
    CROSS JOIN scoped_locations l
    LEFT JOIN stock st ON st.variant_id = v.id AND st.location_id = l.id
    LEFT JOIN online_holds oh ON oh.stock_id = st.id
    LEFT JOIN card_holds ch ON ch.stock_id = st.id
    LEFT JOIN layers ON layers.variant_id = v.id
    LEFT JOIN supply ON supply.variant_id = v.id
    WHERE v.business_id = ${businessId} AND v.id = ANY(${variants})
  `);
  return new Map(result.rows.map(({ variantId, ...stock }) => [variantId, stock]));
}

export async function readLeadTimeSupplier(
  client: DbLike, businessId: number, locationId: number, variantId: number, asOf: string, supplierId?: number,
) {
  const result = await client.execute<{ supplierId: number; configuredDays: number | null }>(sql`
    SELECT s.id AS "supplierId", config.lead_time_days AS "configuredDays"
    FROM suppliers s
    LEFT JOIN supplier_lead_times config ON config.business_id = s.business_id AND config.supplier_id = s.id
      AND config.variant_id = ${variantId}
    WHERE s.business_id = ${businessId} AND s.status = 'active'
    AND s.id = ${supplierId ?? sql`(
      SELECT p.supplier_id FROM purchase_receiving_records r
      JOIN purchases p ON p.business_id = r.business_id AND p.id = r.purchase_id
      JOIN suppliers candidate ON candidate.business_id = p.business_id AND candidate.id = p.supplier_id
      WHERE r.business_id = ${businessId} AND r.location_id = ${locationId} AND r.variant_id = ${variantId}
        AND r.accepted_quantity > 0 AND r.accepted_quantity < 'Infinity'::numeric
        AND r.created_at < ${asOf}::timestamptz AND candidate.status = 'active'
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1
    )`}
  `);
  return result.rows[0];
}

export async function readLeadTimeSuppliers(
  client: DbLike, businessId: number, locationId: number, variantIds: number[], asOf: string,
) {
  if (!variantIds.length) return new Map<number, { supplierId: number; configuredDays: number | null }>();
  const { rows } = await client.execute<{ variantId: number; supplierId: number; configuredDays: number | null }>(sql`
    SELECT DISTINCT ON (r.variant_id) r.variant_id AS "variantId", p.supplier_id AS "supplierId",
      config.lead_time_days AS "configuredDays"
    FROM purchase_receiving_records r
    JOIN purchases p ON p.business_id=r.business_id AND p.id=r.purchase_id
    JOIN suppliers s ON s.business_id=p.business_id AND s.id=p.supplier_id AND s.status='active'
    LEFT JOIN supplier_lead_times config ON config.business_id=s.business_id AND config.supplier_id=s.id AND config.variant_id=r.variant_id
    WHERE r.business_id=${businessId} AND r.location_id=${locationId}
      AND r.variant_id=ANY(${sql.param(variantIds)}::int[]) AND r.accepted_quantity>0
      AND r.accepted_quantity<'Infinity'::numeric AND r.created_at<${asOf}::timestamptz
    ORDER BY r.variant_id, r.created_at DESC, r.id DESC
  `);
  return new Map(rows.map(({ variantId, ...supplier }) => [variantId, supplier]));
}

export async function readLeadTimeObservations(
  client: DbLike, businessId: number, locationId: number, variantId: number, supplierId: number, asOf: string, timezone: string,
) {
  const result = await client.execute<{ firstDays: number; fullDays: number | null; late: boolean | null }>(sql`
    WITH relevant AS (
      SELECT p.id, p.expected_delivery_date, issue.sent_at AT TIME ZONE 'UTC' AS issued_at
      FROM purchases p
      CROSS JOIN LATERAL (
        SELECT MIN(c.sent_at) AS sent_at FROM purchase_communications c
        WHERE c.business_id = p.business_id AND c.purchase_id = p.id
          AND c.supplier_id = p.supplier_id AND c.purchase_revision = p.purchase_revision
          AND ((c.channel = 'email' AND c.status = 'sent') OR (c.channel = 'whatsapp' AND c.status = 'confirmed'))
      ) issue
      WHERE p.business_id = ${businessId} AND p.supplier_id = ${supplierId} AND p.location_id = ${locationId}
        AND issue.sent_at >= ((${asOf}::timestamptz - INTERVAL '730 days') AT TIME ZONE 'UTC')
        AND issue.sent_at < (${asOf}::timestamptz AT TIME ZONE 'UTC')
    ), totals AS (
      SELECT p.id, p.issued_at, p.expected_delivery_date, SUM(i.quantity) AS ordered
      FROM relevant p JOIN purchase_items i ON i.business_id = ${businessId} AND i.purchase_id = p.id
      WHERE i.variant_id = ${variantId} AND i.quantity > 0 AND i.quantity < 'Infinity'::numeric
      GROUP BY p.id, p.issued_at, p.expected_delivery_date
    ), line_progress AS (
      SELECT t.*, r.id AS receipt_id, r.created_at, i.quantity AS line_ordered, r.accepted_quantity,
        SUM(r.accepted_quantity) OVER (
          PARTITION BY i.id ORDER BY r.created_at, r.id ROWS UNBOUNDED PRECEDING
        ) AS line_received
      FROM totals t JOIN purchase_receiving_records r ON r.business_id = ${businessId} AND r.purchase_id = t.id
      JOIN purchase_items i ON i.business_id = r.business_id AND i.id = r.purchase_item_id
        AND i.purchase_id = r.purchase_id AND i.variant_id = r.variant_id
      WHERE r.location_id = ${locationId} AND r.variant_id = ${variantId}
        AND r.accepted_quantity > 0 AND r.accepted_quantity < 'Infinity'::numeric
        AND r.created_at < ${asOf}::timestamptz AND i.quantity > 0 AND i.quantity < 'Infinity'::numeric
    ), receipts AS (
      SELECT *,
        SUM(LEAST(line_ordered, line_received) - LEAST(line_ordered, line_received - accepted_quantity))
          OVER (PARTITION BY id ORDER BY created_at, receipt_id ROWS UNBOUNDED PRECEDING) AS accepted
      FROM line_progress
    ), delivery AS (
      SELECT id, (issued_at AT TIME ZONE ${timezone})::date AS issue_day,
        (MIN(created_at) AT TIME ZONE ${timezone})::date AS first_day,
        (MIN(created_at) FILTER (WHERE accepted >= ordered) AT TIME ZONE ${timezone})::date AS full_day,
        expected_delivery_date
      FROM receipts GROUP BY id, issued_at, expected_delivery_date HAVING MIN(created_at) >= issued_at
    )
    SELECT first_day - issue_day AS "firstDays", full_day - issue_day AS "fullDays",
           full_day > expected_delivery_date AS late
    FROM delivery
  `);
  return result.rows;
}
