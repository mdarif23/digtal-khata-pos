import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";
import { variantNameSql, variantOptionsJoinSql } from "../../utils/variantDisplay.js";

export interface CatalogPurchaseOffer {
  id: number;
  conversionId: number | null;
  factor: number;
  minimum: number | null;
  increment: number | null;
  price: number | null;
  quotedOn: string | null;
  validThrough: string | null;
  currency: string;
  tiers: { minimumQuantity: number; unitPrice: number }[];
}

export interface SupplierEvidence {
  active: boolean;
  locationEligible: boolean;
  availability: "unknown" | "available" | "unavailable" | "discontinued";
  availabilityCheckedOn: string | null;
  offers: CatalogPurchaseOffer[];
  standardDeliveryFee: number | null;
  freeDeliveryMinimum: number | null;
  paymentTermDays: number | null;
  advancePaymentPercent: number | null;
  currency: string;
  termsCurrency: string | null;
  qualityScore: number | null;
  qualitySamples: number | null;
  variantId: number;
  supplierId: number;
  supplierName: string;
  configuredDays: number | null;
  minimumOrderValue: number | null;
  targetOrderValue: number | null;
  quotePrice: number | null;
  quoteDate: string | null;
  quotedPackage: number | null;
  receiptCost: number | null;
  receiptDate: string | null;
  landedCost: number | null;
}

export async function readPlanningCatalog(tx: DbLike, businessId: number, ids: number[]) {
  const { rows } = await tx.execute<{ variantId: number; name: string; sku: string | null }>(sql`
    SELECT v.id AS "variantId", ${variantNameSql(sql`p.name`, sql`options.option_label`)} AS name, v.sku
    FROM product_variants v JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
    ${variantOptionsJoinSql("v", "options")}
    WHERE v.business_id = ${businessId} AND v.id = ANY(${sql.param(ids)}::int[])
      AND v.status = 'active' AND p.status IS DISTINCT FROM 'deleted'
    ORDER BY v.id
  `);
  return rows;
}

export async function readSupplierEvidence(tx: DbLike, businessId: number, locationId: number, ids: number[],
  rfqs: { variantId: number; supplierId: number }[] = [],
) {
  const variants = sql`${sql.param(ids)}::int[]`;
  const { rows } = await tx.execute<SupplierEvidence & Record<string, unknown>>(sql`
    WITH scope AS (
      SELECT timezone, currency, (statement_timestamp() AT TIME ZONE timezone)::date AS today
      FROM businesses WHERE id = ${businessId}
    ), receipts AS (
      SELECT DISTINCT ON (r.variant_id, p.supplier_id) r.variant_id, p.supplier_id, r.id AS receipt_id,
        r.unit_cost, (r.created_at AT TIME ZONE scope.timezone)::date AS received_on,
        r.purchase_item_id, r.created_at
      FROM purchase_receiving_records r JOIN purchases p ON p.id = r.purchase_id AND p.business_id = r.business_id
      CROSS JOIN scope
      WHERE r.business_id = ${businessId} AND r.location_id = ${locationId} AND r.variant_id = ANY(${variants})
        AND (p.currency IS NULL OR p.currency = scope.currency)
        AND p.supplier_id IS NOT NULL AND r.accepted_quantity > 0 AND r.created_at <= statement_timestamp()
        AND r.unit_cost >= 0 AND r.unit_cost < 'Infinity'::numeric
      ORDER BY r.variant_id, p.supplier_id, r.created_at DESC, r.id DESC
    ), quotes AS (
      SELECT DISTINCT ON (q.variant_id, q.supplier_id) q.variant_id, q.supplier_id, q.quoted_price,
        q.package_quantity, q.observation_date
      FROM price_observations q CROSS JOIN scope
      WHERE q.business_id = ${businessId} AND q.variant_id = ANY(${variants}) AND q.observation_date <= scope.today
        AND q.quoted_price >= 0 AND q.quoted_price < 'Infinity'::numeric
        AND (q.package_quantity IS NULL OR q.package_quantity > 0)
      ORDER BY q.variant_id, q.supplier_id, q.observation_date DESC, q.id DESC
    ), configured AS (
      SELECT variant_id, supplier_id, lead_time_days FROM supplier_lead_times
      WHERE business_id = ${businessId} AND variant_id = ANY(${variants})
    ), candidates AS (
      SELECT variant_id, supplier_id FROM receipts UNION
      SELECT variant_id, supplier_id FROM quotes UNION SELECT variant_id, supplier_id FROM configured
      UNION SELECT variant_id, supplier_id FROM supplier_products
        WHERE business_id = ${businessId} AND variant_id = ANY(${variants})
      UNION SELECT r."variantId", r."supplierId" FROM
        jsonb_to_recordset(${JSON.stringify(rfqs)}::jsonb) AS r("variantId" int, "supplierId" int)
    ), ranked AS (
      SELECT c.variant_id AS "variantId", s.id AS "supplierId", s.name AS "supplierName",
        config.lead_time_days AS "configuredDays",
        COALESCE(s.status = 'active', false) AS active,
        coverage.eligible AS "locationEligible",
        COALESCE(sp.availability, 'unknown') AS availability,
        sp.availability_checked_on::text AS "availabilityCheckedOn",
        COALESCE(units.offers, '[]'::jsonb) AS offers, scope.currency, terms.currency AS "termsCurrency",
        terms.standard_delivery_fee::float8 AS "standardDeliveryFee",
        terms.free_delivery_minimum::float8 AS "freeDeliveryMinimum",
        terms.payment_term_days AS "paymentTermDays", terms.advance_payment_percent::float8 AS "advancePaymentPercent",
        quality.score AS "qualityScore", quality.samples AS "qualitySamples",
        CASE WHEN s.order_settings_enabled THEN s.minimum_order_value::float8 END AS "minimumOrderValue",
        CASE WHEN s.order_settings_enabled THEN s.target_order_value::float8 END AS "targetOrderValue",
        q.quoted_price::float8 AS "quotePrice", q.observation_date::text AS "quoteDate", q.package_quantity::float8 AS "quotedPackage",
        r.unit_cost::float8 AS "receiptCost", r.received_on::text AS "receiptDate", landed.unit_cost AS "landedCost",
        row_number() OVER (
          PARTITION BY c.variant_id ORDER BY (s.status = 'active') DESC NULLS LAST, coverage.eligible DESC,
            (sp.availability IS NULL OR sp.availability NOT IN ('unavailable','discontinued')) DESC,
            GREATEST(units.latest_quote, q.observation_date, r.received_on) DESC NULLS LAST, s.id
        ) AS priority
      FROM candidates c
      JOIN suppliers s ON s.business_id = ${businessId} AND s.id = c.supplier_id
      CROSS JOIN scope
      LEFT JOIN supplier_products sp ON sp.business_id = s.business_id AND sp.supplier_id = s.id AND sp.variant_id = c.variant_id
      LEFT JOIN supplier_commercial_terms terms ON terms.business_id = s.business_id AND terms.supplier_id = s.id
      LEFT JOIN LATERAL (
        SELECT max(u.quoted_on) AS latest_quote, jsonb_agg(jsonb_build_object(
          'id', u.id, 'conversionId', u.uom_conversion_id, 'factor', u.conversion_factor, 'minimum', u.minimum_quantity,
          'increment', u.order_increment, 'price', u.quoted_price, 'quotedOn', u.quoted_on, 'validThrough', u.valid_through,
          'currency', u.currency, 'tiers', u.price_tiers
        ) ORDER BY u.id) AS offers
        FROM supplier_purchase_units u WHERE u.business_id = sp.business_id AND u.supplier_product_id = sp.id
      ) units ON true
      CROSS JOIN LATERAL (SELECT
        NOT EXISTS (SELECT 1 FROM supplier_service_locations sl WHERE sl.business_id = s.business_id AND sl.supplier_id = s.id)
        OR EXISTS (SELECT 1 FROM supplier_service_locations sl WHERE sl.business_id = s.business_id AND sl.supplier_id = s.id
          AND sl.location_id = ${locationId}) AS eligible
      ) coverage
      LEFT JOIN LATERAL (
        SELECT (dimension->>'score')::float8 AS score, (dimension->>'samples')::int AS samples
        FROM (
          SELECT ss.evidence FROM supplier_score_snapshots ss
          WHERE ss.business_id = s.business_id AND ss.supplier_id = s.id AND ss.location_id = ${locationId}
            AND ss.captured_on BETWEEN scope.today - 30 AND scope.today
          ORDER BY ss.id DESC LIMIT 1
        ) latest
        CROSS JOIN LATERAL jsonb_array_elements(CASE
          WHEN jsonb_typeof(latest.evidence #> '{score,dimensions}') = 'array' THEN latest.evidence #> '{score,dimensions}'
          ELSE '[]'::jsonb END) AS dimension
        WHERE dimension->>'key' = 'quality' AND dimension->>'usable' = 'true'
        LIMIT 1
      ) quality ON true
      LEFT JOIN receipts r ON r.variant_id = c.variant_id AND r.supplier_id = c.supplier_id
      LEFT JOIN quotes q ON q.variant_id = c.variant_id AND q.supplier_id = c.supplier_id
      LEFT JOIN configured config ON config.variant_id = c.variant_id AND config.supplier_id = c.supplier_id
      LEFT JOIN LATERAL (
        SELECT SUM(b.quantity_received * b.landed_cost_per_unit)::float8 / NULLIF(SUM(b.quantity_received), 0) AS unit_cost
        FROM inventory_batches b
        WHERE b.business_id = ${businessId} AND b.location_id = ${locationId} AND b.variant_id = c.variant_id
          AND b.purchase_item_id = r.purchase_item_id AND b.quantity_received > 0
          AND (b.receiving_record_id = r.receipt_id OR (b.receiving_record_id IS NULL AND b.created_at = r.created_at))
      ) landed ON true
    )
    SELECT * FROM ranked WHERE priority <= 8 ORDER BY "variantId", priority
  `);
  return rows;
}

export async function readDemandSignals(tx: DbLike, businessId: number, locationId: number, ids: number[], window: number) {
  const { rows } = await tx.execute<{ variantId: number; requests: number; requestedUnits: number; interestedRequests: number }>(sql`
    SELECT d.variant_id AS "variantId", count(*)::int AS requests,
      sum(r.quantity)::float8 AS "requestedUnits",
      (count(*) FILTER (WHERE r.interest_status IN ('interested', 'wants_notification')))::int AS "interestedRequests"
    FROM product_demands d JOIN product_demand_requests r ON r.demand_id = d.id AND r.business_id = d.business_id
    WHERE d.business_id = ${businessId} AND r.location_id = ${locationId}
      AND d.variant_id = ANY(${sql.param(ids)}::int[]) AND d.merged_into_id IS NULL
      AND d.status IN ('new','under_review','approved','ordered','partially_received')
      AND r.created_at > statement_timestamp() - ${window} * interval '1 day' AND r.created_at <= statement_timestamp()
    GROUP BY d.variant_id
  `);
  return new Map(rows.map(({ variantId, ...signal }) => [variantId, signal]));
}

export async function readCurrentRfqLinks(tx: DbLike, businessId: number, locationId: number, ids: number[]) {
  const { rows } = await tx.execute<{ variantId: number; requestId: number; supplierId: number; reference: string }>(sql`
    SELECT DISTINCT ON ((line.value->>'variantId')::int, q.supplier_id)
      (line.value->>'variantId')::int AS "variantId", q.request_id AS "requestId", q.supplier_id AS "supplierId",
      revision.terms->>'reference' AS reference
    FROM supplier_quotations q
    JOIN supplier_quotation_requests rfq ON rfq.id = q.request_id AND rfq.business_id = q.business_id AND rfq.location_id = q.location_id
    JOIN supplier_quotation_revisions revision ON revision.quotation_id = q.id AND revision.version = q.version
      AND revision.business_id = q.business_id AND revision.location_id = q.location_id
    JOIN businesses b ON b.id = q.business_id AND b.currency = rfq.currency
    CROSS JOIN LATERAL jsonb_array_elements(revision.terms->'items') AS line(value)
    WHERE q.business_id = ${businessId} AND q.location_id = ${locationId} AND q.status IN ('received', 'under_review', 'accepted')
      AND (revision.terms->>'quotedOn') <= (now() AT TIME ZONE b.timezone)::date::text
      AND (revision.terms->>'validThrough') >= (now() AT TIME ZONE b.timezone)::date::text
      AND (line.value->>'variantId')::int = ANY(${sql.param(ids)}::int[])
    ORDER BY (line.value->>'variantId')::int, q.supplier_id, revision.created_at DESC, q.id DESC
  `);
  return rows;
}
