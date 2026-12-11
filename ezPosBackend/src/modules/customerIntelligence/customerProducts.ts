import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { listActiveBundlePromotions } from "../pricing/promotions.service.js";
import { attributedCustomerSql, identityJoinsSql } from "./customerAnalytics.js";

export async function getBuyAgain(businessId: number, locationId: number, day: string, customerId: number) {
  const result = await db.execute<{ variantId: number; name: string; sku: string; purchases: number }>(sql`
    WITH recent AS MATERIALIZED (
      SELECT s.id FROM sales s ${identityJoinsSql}
      WHERE s.business_id=${businessId} AND s.location_id=${locationId} AND s.status='completed'
        AND ${attributedCustomerSql}=${customerId}
      ORDER BY s.created_at DESC, s.id DESC LIMIT 50
    )
    SELECT v.id AS "variantId", p.name, v.sku, count(DISTINCT s.id)::int AS purchases
    FROM recent s JOIN sale_items si ON si.sale_id=s.id AND si.business_id=${businessId}
    JOIN product_variants v ON v.id=si.variant_id AND v.business_id=si.business_id
    JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    JOIN inventory_stock stock ON stock.business_id=v.business_id AND stock.variant_id=v.id AND stock.location_id=${locationId}
    WHERE ${eligibleProduct(businessId, locationId, day)}
      AND si.quantity > COALESCE((
        SELECT sum(ri.quantity) FROM sale_refund_items ri
        JOIN sale_refunds r ON r.id=ri.refund_id AND r.business_id=ri.business_id AND r.sale_id=s.id
        WHERE ri.business_id=si.business_id AND ri.sale_item_id=si.id
      ), 0)
    GROUP BY v.id, p.name, v.sku
    ORDER BY purchases DESC, max(s.id) DESC, v.id LIMIT 8
  `);
  return result.rows;
}

function eligibleProduct(businessId: number, locationId: number, day: string) {
  return sql`p.status='active' AND v.status='active'
    AND p.tracking_type IS DISTINCT FROM 'serial' AND NOT v.sold_by_weight
    AND stock.quantity - coalesce(stock.reserved_quantity, 0) >= 1
    AND EXISTS (
      SELECT 1 FROM inventory_batches b WHERE b.business_id=${businessId} AND b.location_id=${locationId}
        AND b.variant_id=v.id AND b.quantity_remaining >= 1 AND (b.expiry_date IS NULL OR b.expiry_date > ${day}::date)
    )`;
}

export async function getMatchingBundles(businessId: number, locationId: number, day: string, customerId: number) {
  const [favorites, active] = await Promise.all([
    getBuyAgain(businessId, locationId, day, customerId),
    listActiveBundlePromotions(businessId, locationId),
  ]);
  if (!favorites.length || !active.length) return [];
  const names = new Map(favorites.map((item) => [item.variantId, item.name]));
  const matching = active.filter((bundle) => bundle.components.some((component) => names.has(component.variantId)));
  if (!matching.length) return [];
  const variantIds = [...new Set(matching.flatMap((bundle) => bundle.components.map((component) => component.variantId)))];
  const [availability, eligible] = await Promise.all([
    db.execute<{ id: number; quantity: number }>(sql`
      SELECT v.id, least(stock.quantity-coalesce(stock.reserved_quantity,0),batches.quantity)::float8 AS quantity
      FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
      JOIN inventory_stock stock ON stock.business_id=v.business_id AND stock.variant_id=v.id AND stock.location_id=${locationId}
      JOIN LATERAL (
        SELECT coalesce(sum(b.quantity_remaining),0) AS quantity FROM inventory_batches b
        WHERE b.business_id=v.business_id AND b.location_id=stock.location_id AND b.variant_id=v.id AND b.quantity_remaining>0
          AND (b.expiry_date IS NULL OR b.expiry_date>${day}::date)
      ) batches ON true
      WHERE v.business_id=${businessId} AND p.status='active' AND v.status='active'
        AND p.tracking_type IS DISTINCT FROM 'serial' AND NOT v.sold_by_weight
        AND v.id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(variantIds)}::jsonb))
    `),
    db.execute<{ id: number }>(sql`
      SELECT p.id FROM pricing_promotions p WHERE p.business_id=${businessId}
        AND p.id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(matching.map(({ id }) => id))}::jsonb))
        AND NOT p.crm_audience_required
        AND NOT EXISTS (SELECT 1 FROM promotion_customer_groups g WHERE g.business_id=p.business_id AND g.promotion_id=p.id)
        AND (p.per_customer_limit IS NULL OR p.per_customer_limit > (SELECT count(*) FROM promotion_usage u
          WHERE u.business_id=p.business_id AND u.promotion_id=p.id AND u.customer_id=${customerId}))
    `),
  ]);
  const quantities = new Map(availability.rows.map(({ id, quantity }) => [id, quantity]));
  const eligibleIds = new Set(eligible.rows.map(({ id }) => id));
  return matching.filter((bundle) => eligibleIds.has(bundle.id) && bundle.components.every((component) =>
    (quantities.get(component.variantId) ?? 0) >= component.quantity,
  )).slice(0, 3).map((bundle) => ({ ...bundle, matches: [...new Set(bundle.components.flatMap((component) => {
    const name = names.get(component.variantId);
    return name ? [name] : [];
  }))] }));
}

export async function getBasketPairs(businessId: number, locationId: number, day: string) {
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
    return tx.execute<{
      leftVariantId: number; rightVariantId: number; leftName: string; rightName: string;
      support: number; lift: number; confidence: number; baskets: number;
    }>(sql`
      WITH recent AS MATERIALIZED (
        SELECT id FROM sales WHERE business_id=${businessId} AND location_id=${locationId} AND status='completed'
          AND created_at >= now() - interval '90 days'
        ORDER BY created_at DESC, id DESC LIMIT 1000
      ), lines AS MATERIALIZED (
        SELECT DISTINCT s.id AS sale, si.variant_id AS variant
        FROM recent s JOIN sale_items si ON si.sale_id=s.id AND si.business_id=${businessId}
        WHERE si.quantity > COALESCE((
          SELECT sum(ri.quantity) FROM sale_refund_items ri
          JOIN sale_refunds r ON r.id=ri.refund_id AND r.business_id=ri.business_id AND r.sale_id=s.id
          WHERE ri.business_id=si.business_id AND ri.sale_item_id=si.id
        ), 0)
      ), eligible AS (
        SELECT v.id, p.name FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
        JOIN inventory_stock stock ON stock.business_id=v.business_id AND stock.variant_id=v.id AND stock.location_id=${locationId}
        WHERE v.business_id=${businessId} AND ${eligibleProduct(businessId, locationId, day)}
      ), counts AS (
        SELECT variant, count(*)::float8 AS n FROM lines GROUP BY variant
      ), screened AS (
        SELECT l.* FROM lines l JOIN eligible e ON e.id=l.variant JOIN counts c ON c.variant=l.variant AND c.n>=3
      ), paired AS (
        SELECT a.variant AS l, b.variant AS r, count(*)::float8 AS n
        FROM screened a JOIN screened b ON a.sale=b.sale AND a.variant < b.variant
        GROUP BY a.variant,b.variant HAVING count(*)>=3
      ), total AS (SELECT count(*)::int AS n FROM recent)
      SELECT pair.l AS "leftVariantId", pair.r AS "rightVariantId", le.name AS "leftName", re.name AS "rightName",
        pair.n/total.n AS support, pair.n*total.n/(l.n*r.n) AS lift, pair.n/l.n AS confidence, total.n AS baskets
      FROM paired pair CROSS JOIN total
      JOIN counts l ON l.variant=pair.l JOIN counts r ON r.variant=pair.r
      JOIN eligible le ON le.id=pair.l JOIN eligible re ON re.id=pair.r
      WHERE pair.n*total.n > l.n*r.n
      ORDER BY lift DESC, pair.n DESC, pair.l, pair.r LIMIT 20
    `);
  });
  return result.rows;
}
