import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { units } from "../../db/schema/units.js";
import { buildVariantNameFromLabel } from "../../utils/variantDisplay.js";
import { NotFoundError } from "../../utils/handleError.js";
import type { DbLike } from "../../services/audit.js";
import type {
  PriceHistoryQuery,
  PriceOverviewQuery,
} from "./schemas/priceHistory.schema.js";

// Actual prices come from accepted receipts. Older purchase batches supply
// evidence for lines that predate receipt records.

export interface PriceOverviewRow {
  currency: string | null;
  variantId: number;
  sku: string | null;
  productId: number;
  productName: string;
  variantOptions: string | null;
  variantName: string | null;
  categoryName: string;
  unitName: string | null;
  latestPrice: number | null;
  previousPrice: number | null;
  lowestPrice: number;
  highestPrice: number;
  averagePrice: number | null;
  purchaseCount: number;
  totalReceivedQuantity: number;
  lastPurchaseDate: string | Date | null;
  lastSupplierId: number | null;
  lastSupplierName: string | null;
  priceChangePercent: number | null;
  /** Latest recorded quotation (normalized per unit) for this row's scope. */
  latestQuotation: number | null;
  lastObservationDate: string | Date | null;
}

export interface SupplierPriceRow {
  currency: string | null;
  supplierId: number | null;
  supplierName: string | null;
  latestPrice: number | null;
  previousPrice: number | null;
  lowestPrice: number;
  highestPrice: number;
  averagePrice: number | null;
  purchaseCount: number;
  lastPurchaseDate: string | Date | null;
  priceChangePercent: number | null;
  /** Latest recorded quotation from this supplier, normalized per unit. */
  latestQuotation: number | null;
  lastObservationDate: string | Date | null;
}

export interface ObservationRecord {
  id: number;
  observationDate: string;
  supplierId: number | null;
  supplierName: string | null;
  quotedPrice: number;
  packageQuantity: number | null;
  unitPrice: number | null;
  notes: string | null;
}

export interface PriceEventRecord {
  eventId: string;
  receivedOn: string;
  currency: string | null;
  source: "receipt" | "legacy_batch";
  agreedUnitCost: number;
  agreedCurrency: string | null;
  purchaseId: number;
  purchaseOrderNumber: string;
  purchaseDate: string | Date;
  supplierId: number | null;
  supplierName: string | null;
  unitCost: number;
  quantity: number;
  receivedQuantity: number;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

export interface PriceHistoryDetail {
  variant: {
    variantId: number;
    productId: number;
    productName: string;
    variantOptions: string;
    variantName: string;
    sku: string | null;
    unitName: string | null;
    sellingPrice: number;
  };
  summary: {
    currency: string | null;
    latestPrice: number | null;
    previousPrice: number | null;
    lowestPrice: number | null;
    highestPrice: number | null;
    averagePrice: number | null;
    purchaseCount: number;
    totalReceivedQuantity: number;
    lastPurchaseDate: string | Date | null;
    priceChangeAmount: number | null;
    priceChangePercent: number | null;
  };
  suppliers: SupplierPriceRow[];
  records: Paginated<PriceEventRecord>;
  /** Market quotations ("Quick Price Check") — always labeled as quotations. */
  observations: {
    data: ObservationRecord[];
    total: number;
  };
}

/**
 * The received price events CTE shared by every query in this module.
 * Filters (date range, supplier) prune events before aggregation so the
 * comparison always answers "for this range / this supplier".
 */
export function receivedEventsCte(
  businessId: number,
  params: {
    locationId: number; variantId?: number | undefined; variantIds?: number[] | undefined;
    from?: string | undefined; to?: string | undefined; supplierId?: number | undefined;
  },
): SQL {
  return sql`
    WITH receipt_costs AS (
      SELECT r.id AS event_id, r.purchase_item_id, r.variant_id, r.unit_cost,
             r.accepted_quantity AS received_quantity, r.created_at AS purchase_date,
             r.currency, 'receipt' AS source
      FROM purchase_receiving_records r
      WHERE r.business_id = ${businessId} AND r.location_id = ${params.locationId}
        AND r.accepted_quantity > 0 AND r.accepted_quantity < 'Infinity'::numeric
        ${params.variantId === undefined ? sql`` : sql`AND r.variant_id = ${params.variantId}`}
        ${params.variantIds === undefined ? sql`` : sql`AND r.variant_id = ANY(${sql.param(params.variantIds)}::int[])`}
      UNION ALL
      SELECT b.id, b.purchase_item_id, b.variant_id, b.purchase_price,
             b.quantity_received::numeric, b.created_at, NULL, 'legacy_batch'
      FROM inventory_batches b
      WHERE b.business_id = ${businessId} AND b.location_id = ${params.locationId}
        AND b.purchase_item_id IS NOT NULL AND b.quantity_received > 0 AND b.quantity_received < 'Infinity'::float8
        ${params.variantId === undefined ? sql`` : sql`AND b.variant_id = ${params.variantId}`}
        ${params.variantIds === undefined ? sql`` : sql`AND b.variant_id = ANY(${sql.param(params.variantIds)}::int[])`}
        AND NOT EXISTS (
          SELECT 1 FROM purchase_receiving_records r
          WHERE r.business_id = b.business_id AND r.purchase_item_id = b.purchase_item_id AND r.accepted_quantity > 0
        )
    ), all_events AS (
      SELECT evidence.*, pi.id AS item_id, pi.quantity, pi.unit_cost AS agreed_unit_cost,
             p.id AS purchase_id, p.supplier_id, p.purchase_date AS ordered_at, p.currency AS agreed_currency,
             (evidence.purchase_date AT TIME ZONE biz.timezone)::date AS received_on
      FROM receipt_costs evidence
      JOIN purchase_items pi ON pi.id = evidence.purchase_item_id AND pi.business_id = ${businessId}
      JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
      JOIN businesses biz ON biz.id = pi.business_id
      WHERE p.status IN ('received', 'partially_received') AND evidence.unit_cost >= 0 AND evidence.unit_cost < 'Infinity'::numeric
        ${params.supplierId ? sql`AND p.supplier_id = ${params.supplierId}` : sql``}
        ${params.from ? sql`AND evidence.purchase_date >= (${params.from}::date::timestamp AT TIME ZONE biz.timezone)` : sql``}
        ${params.to ? sql`AND evidence.purchase_date < ((${params.to}::date + 1)::timestamp AT TIME ZONE biz.timezone)` : sql``}
    ), events AS (
      SELECT * FROM (
        SELECT all_events.*, FIRST_VALUE(currency) OVER (
          PARTITION BY variant_id ORDER BY purchase_date DESC, source DESC, event_id DESC
        ) AS latest_currency
        FROM all_events
      ) ranked WHERE currency IS NOT DISTINCT FROM latest_currency
    )`;
}

function productFilters(
  params: { search?: string | undefined; categoryId?: number | undefined },
): SQL {
  const searchFilter = params.search ? `%${params.search}%` : null;
  return sql`
    ${params.categoryId ? sql`AND prod.category_id = ${params.categoryId}` : sql``}
    ${searchFilter
      ? sql`AND (prod.name ILIKE ${searchFilter} OR pv.sku ILIKE ${searchFilter})`
      : sql``}`;
}

function round2(value: number | null): number | null {
  return value === null ? null : Number(value.toFixed(2));
}

export function getPriceOverview(businessId: number, params: PriceOverviewQuery & { locationId: number }) {
  return db.transaction((tx) => readPriceOverview(tx, businessId, params), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readPriceOverview(
  tx: DbLike,
  businessId: number,
  params: PriceOverviewQuery & { locationId: number },
): Promise<Paginated<PriceOverviewRow>> {
  const page = params.page || 1;
  const limit = params.limit || 50;
  const offset = (page - 1) * limit;
  const events = receivedEventsCte(businessId, params);
  const filters = productFilters(params);

  const countQuery = await tx.execute(sql`
    ${events}
    SELECT COUNT(DISTINCT e.variant_id)::int AS total
    FROM events e
    JOIN product_variants pv ON pv.id = e.variant_id
      AND pv.business_id = ${businessId}
    JOIN products prod ON prod.id = pv.product_id
    WHERE 1 = 1${filters}
  `);

  const listQuery = await tx.execute(sql`
    ${events}
    SELECT
      q.*,
      concat(q."productName", CASE WHEN q."variantOptions" IS NOT NULL AND btrim(q."variantOptions") <> '' THEN concat(' (', q."variantOptions", ')') ELSE '' END) AS "variantName"
    FROM (
      SELECT
        pv.id AS "variantId",
        pv.sku,
        prod.id AS "productId",
        prod.name AS "productName",
        (SELECT string_agg(vo.value, ', ' ORDER BY vv.option_id)
         FROM variant_values vv
         JOIN variant_options vo ON vo.id = vv.option_id
         WHERE vv.variant_id = pv.id) AS "variantOptions",
        COALESCE(cat.name, 'Uncategorized') AS "categoryName",
        u.name AS "unitName",
        agg."lowestPrice",
        agg."highestPrice",
        agg."averagePrice",
        agg."purchaseCount",
        agg."totalReceivedQuantity",
        latest.currency,
        latest.unit_cost::float8 AS "latestPrice",
        latest.purchase_date AS "lastPurchaseDate",
        latest.supplier_id AS "lastSupplierId",
        latest.supplier_name AS "lastSupplierName",
        prev.unit_cost::float8 AS "previousPrice",
        obs."latestQuotation",
        obs."lastObservationDate",
        CASE
          WHEN prev.unit_cost IS NOT NULL AND prev.unit_cost > 0
          THEN ROUND(((latest.unit_cost - prev.unit_cost) / prev.unit_cost * 100)::numeric, 2)::float8
          ELSE NULL
        END AS "priceChangePercent"
      FROM product_variants pv
      JOIN products prod ON prod.id = pv.product_id
      LEFT JOIN categories cat ON cat.id = prod.category_id
      LEFT JOIN units u ON u.id = prod.unit_id
      JOIN (
        SELECT variant_id,
               MIN(unit_cost)::float8 AS "lowestPrice",
               MAX(unit_cost)::float8 AS "highestPrice",
               ROUND((SUM(unit_cost * received_quantity) / NULLIF(SUM(received_quantity), 0))::numeric, 2)::float8 AS "averagePrice",
               COUNT(DISTINCT purchase_id)::int AS "purchaseCount",
               SUM(received_quantity)::float8 AS "totalReceivedQuantity"
        FROM events
        GROUP BY variant_id
      ) agg ON agg.variant_id = pv.id
      LEFT JOIN LATERAL (
        SELECT e.unit_cost, e.received_on AS purchase_date, e.supplier_id, e.currency, s.name AS supplier_name
        FROM events e
        LEFT JOIN suppliers s ON s.id = e.supplier_id
        WHERE e.variant_id = pv.id
        ORDER BY e.purchase_date DESC, e.source DESC, e.event_id DESC
        LIMIT 1
      ) latest ON true
      LEFT JOIN LATERAL (
        SELECT e.unit_cost
        FROM events e
        WHERE e.variant_id = pv.id
        ORDER BY e.purchase_date DESC, e.source DESC, e.event_id DESC
        OFFSET 1 LIMIT 1
      ) prev ON true
      LEFT JOIN LATERAL (
        SELECT
          ROUND(CASE WHEN po.package_quantity IS NOT NULL AND po.package_quantity > 0
                     THEN po.quoted_price / po.package_quantity
                     ELSE po.quoted_price END::numeric, 2)::float8 AS "latestQuotation",
          po.observation_date AS "lastObservationDate"
        FROM price_observations po
        WHERE po.business_id = ${businessId}
          AND po.variant_id = pv.id
          ${params.supplierId ? sql`AND po.supplier_id = ${params.supplierId}` : sql``}
        ORDER BY po.observation_date DESC, po.id DESC
        LIMIT 1
      ) obs ON true
      WHERE pv.business_id = ${businessId}${filters}
      ORDER BY prod.name ASC, pv.sku ASC
      LIMIT ${limit} OFFSET ${offset}
    ) q
  `);

  return {
    data: listQuery.rows as unknown as PriceOverviewRow[],
    total: Number(countQuery.rows[0]?.total ?? 0),
    page,
    limit,
  };
}

export function getVariantPriceHistory(businessId: number, variantId: number, params: PriceHistoryQuery & { locationId: number }) {
  return db.transaction((tx) => readVariantPriceHistory(tx, businessId, variantId, params), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readVariantPriceHistory(
  tx: DbLike,
  businessId: number,
  variantId: number,
  params: PriceHistoryQuery & { locationId: number },
): Promise<PriceHistoryDetail> {
  const [variant] = await tx
    .select({
      variantId: productVariants.id,
      productId: products.id,
      productName: products.name,
      variantOptions: sql<string | null>`(
        SELECT string_agg(vo.value, ', ' ORDER BY vv.option_id)
        FROM variant_values vv
        JOIN variant_options vo ON vo.id = vv.option_id
        WHERE vv.variant_id = ${productVariants.id}
      )`,
      sku: productVariants.sku,
      unitName: units.name,
      sellingPrice: productVariants.sellingPrice,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .leftJoin(units, eq(units.id, products.unitId))
    .where(
      and(
        eq(productVariants.id, variantId),
        eq(productVariants.businessId, businessId),
      ),
    )
    .limit(1);
  if (!variant) throw new NotFoundError("Variant not found.");
  const variantLabel = buildVariantNameFromLabel(variant.productName, variant.variantOptions);

  const events = receivedEventsCte(businessId, { ...params, variantId });

  const summaryQuery = await tx.execute(sql`
    ${events}
    SELECT
      (SELECT e.unit_cost FROM events e
       ORDER BY e.purchase_date DESC, e.source DESC, e.event_id DESC LIMIT 1)::float8 AS "latestPrice",
      (SELECT e.unit_cost FROM events e
       ORDER BY e.purchase_date DESC, e.source DESC, e.event_id DESC OFFSET 1 LIMIT 1)::float8 AS "previousPrice",
      MAX(e.currency) AS currency,
      MIN(e.unit_cost)::float8 AS "lowestPrice",
      MAX(e.unit_cost)::float8 AS "highestPrice",
      ROUND((SUM(e.unit_cost * e.received_quantity) / NULLIF(SUM(e.received_quantity), 0))::numeric, 2)::float8 AS "averagePrice",
      COUNT(DISTINCT e.purchase_id)::int AS "purchaseCount",
      COALESCE(SUM(e.received_quantity), 0)::float8 AS "totalReceivedQuantity",
      MAX(e.received_on)::text AS "lastPurchaseDate"
    FROM events e
  `);

  const supplierQuery = await tx.execute(sql`
    ${events}, supplier_events AS (
      SELECT all_events.*,
        FIRST_VALUE(currency) OVER (PARTITION BY supplier_id ORDER BY purchase_date DESC, source DESC, event_id DESC) AS supplier_currency
      FROM all_events
    ), comparable AS (
      SELECT * FROM supplier_events WHERE currency IS NOT DISTINCT FROM supplier_currency
    ), supplier_stats AS (
      SELECT supplier_id, MAX(currency) AS currency,
        (array_agg(unit_cost ORDER BY purchase_date DESC, source DESC, event_id DESC))[1] AS latest,
        (array_agg(unit_cost ORDER BY purchase_date DESC, source DESC, event_id DESC))[2] AS previous,
        MIN(unit_cost)::float8 AS "lowestPrice", MAX(unit_cost)::float8 AS "highestPrice",
        ROUND(SUM(unit_cost * received_quantity) / NULLIF(SUM(received_quantity), 0), 2)::float8 AS "averagePrice",
        COUNT(DISTINCT purchase_id)::int AS "purchaseCount", MAX(received_on)::text AS "lastPurchaseDate"
      FROM comparable GROUP BY supplier_id
    )
    SELECT
      e.supplier_id AS "supplierId",
      s.name AS "supplierName",
      e.currency, e.latest::float8 AS "latestPrice", e.previous::float8 AS "previousPrice",
      e."lowestPrice", e."highestPrice", e."averagePrice", e."purchaseCount", e."lastPurchaseDate",
      obs."latestQuotation",
      obs."lastObservationDate",
      CASE
        WHEN e.previous > 0
        THEN ROUND((e.latest - e.previous) / e.previous * 100, 2)::float8
        ELSE NULL
      END AS "priceChangePercent"
    FROM supplier_stats e
    LEFT JOIN suppliers s ON s.id = e.supplier_id AND s.business_id = ${businessId}
    LEFT JOIN LATERAL (
      SELECT
        ROUND(CASE WHEN po.package_quantity IS NOT NULL AND po.package_quantity > 0
                   THEN po.quoted_price / po.package_quantity
                   ELSE po.quoted_price END::numeric, 2)::float8 AS "latestQuotation",
        po.observation_date AS "lastObservationDate"
      FROM price_observations po
      WHERE po.business_id = ${businessId}
        AND po.variant_id = ${variantId}
        AND po.supplier_id = e.supplier_id
      ORDER BY po.observation_date DESC, po.id DESC
      LIMIT 1
    ) obs ON true
    ORDER BY e.currency NULLS LAST, e.latest ASC, e.supplier_id
  `);

  const observationFilter = sql`po.business_id = ${businessId} AND po.variant_id = ${variantId}
    ${params.supplierId ? sql`AND po.supplier_id = ${params.supplierId}` : sql``}
    ${params.from ? sql`AND po.observation_date >= ${params.from}::date` : sql``}
    ${params.to ? sql`AND po.observation_date <= ${params.to}::date` : sql``}`;
  const observationsQuery = await tx.execute(sql`
    SELECT
      po.id,
      po.observation_date AS "observationDate",
      po.supplier_id AS "supplierId",
      s.name AS "supplierName",
      po.quoted_price::float8 AS "quotedPrice",
      po.package_quantity::float8 AS "packageQuantity",
      ROUND(CASE WHEN po.package_quantity IS NOT NULL AND po.package_quantity > 0
                 THEN po.quoted_price / po.package_quantity
                 ELSE po.quoted_price END::numeric, 2)::float8 AS "unitPrice",
      po.notes
    FROM price_observations po
    LEFT JOIN suppliers s ON s.id = po.supplier_id
    WHERE ${observationFilter}
    ORDER BY po.observation_date DESC, po.id DESC
    LIMIT 20
  `);
  const observationsCount = await tx.execute(sql`
    SELECT COUNT(*)::int AS total
    FROM price_observations po
    WHERE ${observationFilter}
  `);

  const page = params.page || 1;
  const limit = params.limit || 50;
  const offset = (page - 1) * limit;

  const recordsCount = await tx.execute(sql`
    ${events}
    SELECT COUNT(*)::int AS total FROM all_events
  `);
  const recordsQuery = await tx.execute(sql`
    ${events}
    SELECT
      e.purchase_id AS "purchaseId",
      p.purchase_order_number AS "purchaseOrderNumber",
      e.ordered_at AS "purchaseDate",
      e.received_on::text AS "receivedOn",
      concat(e.source, ':', e.event_id) AS "eventId",
      e.currency, e.source, e.agreed_unit_cost::float8 AS "agreedUnitCost",
      e.agreed_currency AS "agreedCurrency",
      e.supplier_id AS "supplierId",
      s.name AS "supplierName",
      e.unit_cost::float8 AS "unitCost",
      e.quantity::float8 AS "quantity",
      e.received_quantity::float8 AS "receivedQuantity"
    FROM all_events e
    JOIN purchases p ON p.id = e.purchase_id
    LEFT JOIN suppliers s ON s.id = e.supplier_id
    ORDER BY e.purchase_date DESC, e.source DESC, e.event_id DESC
    LIMIT ${limit} OFFSET ${offset}
  `);

  const summaryRow = summaryQuery.rows[0] as {
    currency: string | null;
    latestPrice: number | null;
    previousPrice: number | null;
    lowestPrice: number | null;
    highestPrice: number | null;
    averagePrice: number | null;
    purchaseCount: number;
    totalReceivedQuantity: number;
    lastPurchaseDate: string | Date | null;
  };

  const changeAmount =
    summaryRow.latestPrice !== null && summaryRow.previousPrice !== null
      ? round2(summaryRow.latestPrice - summaryRow.previousPrice)
      : null;
  const changePercent =
    changeAmount !== null && summaryRow.previousPrice !== null && summaryRow.previousPrice > 0
      ? Number((((summaryRow.latestPrice! - summaryRow.previousPrice) / summaryRow.previousPrice) * 100).toFixed(2))
      : null;

  return {
    variant: {
      variantId: variant.variantId,
      productId: variant.productId,
      productName: variant.productName,
      variantOptions: variant.variantOptions ?? "",
      variantName: variantLabel,
      sku: variant.sku,
      unitName: variant.unitName,
      sellingPrice: Number(variant.sellingPrice),
    },
    summary: {
      currency: summaryRow.currency,
      latestPrice: summaryRow.latestPrice,
      previousPrice: summaryRow.previousPrice,
      lowestPrice: summaryRow.lowestPrice,
      highestPrice: summaryRow.highestPrice,
      averagePrice: summaryRow.averagePrice,
      purchaseCount: summaryRow.purchaseCount,
      totalReceivedQuantity: summaryRow.totalReceivedQuantity,
      lastPurchaseDate: summaryRow.lastPurchaseDate,
      priceChangeAmount: changeAmount,
      priceChangePercent: changePercent,
    },
    suppliers: supplierQuery.rows as unknown as SupplierPriceRow[],
    records: {
      data: recordsQuery.rows as unknown as PriceEventRecord[],
      total: Number(recordsCount.rows[0]?.total ?? 0),
      page,
      limit,
    },
    observations: {
      data: observationsQuery.rows as unknown as ObservationRecord[],
      total: Number(observationsCount.rows[0]?.total ?? 0),
    },
  };
}
