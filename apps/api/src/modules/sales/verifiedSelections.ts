import { sql, type SQL } from "drizzle-orm";

// A checkout already persists its exact lines alongside one timed hold per
// stock row. Match that row too, so a released or expired hold never blocks
// another sale. Finalization releases its own rows inside the sale transaction.
function heldLines(businessId: number, locationId: number | SQL, variantId: number) {
  return sql`FROM pos_card_stock_holds h
    JOIN inventory_stock st ON st.id=h.stock_id AND st.business_id=h.business_id
    JOIN pos_card_checkouts c ON c.business_id=h.business_id AND c.checkout_id=h.checkout_id
    CROSS JOIN LATERAL jsonb_array_elements(c.payload->'items') AS held(line)
    WHERE h.business_id=${businessId} AND st.location_id=${locationId} AND st.variant_id=${variantId}
      AND h.expires_at>now() AND c.status IN ('pending','review')
      AND held.line->>'variantId'=${String(variantId)}`;
}

export function heldBatchUnits(businessId: number, locationId: number, variantId: number, batch: SQL) {
  return sql<number>`(SELECT coalesce(sum(CASE WHEN held.line->>'trackedPackSize' IS NOT NULL
      THEN h.quantity ELSE (held.line->>'quantity')::double precision END),0)
    ${heldLines(businessId,locationId,variantId)}
    AND held.line->>'batchId'=(${batch})::text)`;
}

export function serialNotHeld(businessId: number, locationId: number | SQL, variantId: number, serial: SQL) {
  return sql`NOT EXISTS (SELECT 1 ${heldLines(businessId,locationId,variantId)}
    AND jsonb_exists(held.line->'serialNumbers',${serial}))`;
}
