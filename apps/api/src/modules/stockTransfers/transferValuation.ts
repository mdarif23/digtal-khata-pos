import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";

export async function readTransferCustodyValue(client: DbLike, businessId: number) {
  const { rows } = await client.execute<{ inTransit: string; exceptions: string }>(sql`
    WITH shipment_lots AS (
      SELECT si.quantity_resolved, si.resolved_serials, lot.value,
        (lot.value->>'quantity')::numeric AS quantity,
        COALESCE(SUM((lot.value->>'quantity')::numeric) OVER (
          PARTITION BY si.id ORDER BY lot.ordinality ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ), 0) AS preceding
      FROM stock_transfer_shipment_items si
      CROSS JOIN LATERAL jsonb_array_elements(si.lots) WITH ORDINALITY lot
      WHERE si.business_id = ${businessId} AND si.quantity_resolved < si.quantity
    ), legacy_lines AS (
      SELECT i.id, i.unit_cost, i.shipped_lots, i.quantity_shipped,
        i.quantity_received + COALESCE((SELECT SUM(e.quantity) FROM stock_transfer_exceptions e
          WHERE e.business_id = i.business_id AND e.transfer_id = i.transfer_id AND e.item_id = i.id), 0) AS resolved
      FROM stock_transfer_items i
      JOIN stock_transfers t ON t.business_id = i.business_id AND t.id = i.transfer_id
      WHERE i.business_id = ${businessId} AND t.status IN ('shipped', 'partially_received')
        AND NOT EXISTS (SELECT 1 FROM stock_transfer_shipments sh WHERE sh.business_id = i.business_id AND sh.transfer_id = t.id)
    ), legacy_lots AS (
      SELECT ll.resolved, lot.value, (lot.value->>'quantity')::numeric AS quantity,
        COALESCE(SUM((lot.value->>'quantity')::numeric) OVER (
          PARTITION BY ll.id ORDER BY lot.ordinality ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ), 0) AS preceding
      FROM legacy_lines ll CROSS JOIN LATERAL jsonb_array_elements(ll.shipped_lots) WITH ORDINALITY lot
    ), open_lots AS (
      SELECT value, CASE
        WHEN jsonb_array_length(resolved_serials) > 0 AND jsonb_array_length(value->'serials') > 0 THEN
          (SELECT COUNT(*) FROM jsonb_array_elements_text(value->'serials') s(serial) WHERE NOT (resolved_serials ? s.serial))
        ELSE GREATEST(0, quantity - GREATEST(0, quantity_resolved - preceding)) END AS remaining
      FROM shipment_lots
      UNION ALL
      SELECT value, GREATEST(0, quantity - GREATEST(0, resolved - preceding)) FROM legacy_lots
    )
    SELECT (
      COALESCE((SELECT SUM(remaining * ((value->>'purchasePrice')::numeric + COALESCE((value->>'additionalCostPerUnit')::numeric, 0))) FROM open_lots), 0)
      + COALESCE((SELECT SUM(GREATEST(0, quantity_shipped - resolved) * unit_cost) FROM legacy_lines WHERE shipped_lots IS NULL), 0)
    )::text AS "inTransit",
    COALESCE((SELECT SUM((lot->>'quantity')::numeric * ((lot->>'purchasePrice')::numeric + COALESCE((lot->>'additionalCostPerUnit')::numeric, 0)))
      FROM stock_transfer_exceptions e CROSS JOIN LATERAL jsonb_array_elements(e.lots) lot
      WHERE e.business_id = ${businessId} AND e.resolved_at IS NULL), 0)::text AS exceptions
  `);
  return rows[0] ?? { inTransit: "0", exceptions: "0" };
}
