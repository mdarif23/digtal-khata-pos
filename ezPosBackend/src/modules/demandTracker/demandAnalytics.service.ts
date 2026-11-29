import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getBusinessTimezone } from "../../services/ledger.js";

/**
 * Demand analytics (Phase 5) — one read-only endpoint powering the
 * Analytics tab. All numbers come from real operational tables:
 * - Volume side: product_demand_requests (immutable history).
 * - Workflow side: current demand statuses.
 * - Conversion side: purchase_items.received_quantity for what actually
 *   arrived, and sale_items.cost_at_sale for what actually sold — the same
 *   COGS snapshot the Finance P&L posts to the ledger, so demand
 *   profitability RECONCILES with it by construction. Estimated demand and
 *   actual sales are never mixed: potentialQuantity is reported next to
 *   unitsSold, never merged into it.
 *
 * Refund netting copies the verified reports formulas (getProductSalesReport
 * shape): revenue nets refunded money; cost nets restocked cost back only
 * for `restock` dispositions. Refunds attribute to the ORIGINAL sale's
 * window (conversion is per-product lifetime, unlike the reports' refund-
 * date attribution which serves period P&Ls).
 *
 * Definitions (documented in the phase report):
 * - everApproved: status IN approved|ordered|partially_received|available
 * - introduced:   product linked AND status IN partially_received|available
 *                 (goods actually arrived at least once)
 * - introducedRate = introduced / everApproved
 * - sellThrough    = unitsSold / unitsReceived (per product)
 * - requestToPurchase = distinct interested customers who later bought /
 *                 distinct interested customers (with a customer record)
 */

export interface DemandAnalyticsParams {
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  locationId?: number | null | undefined;
  granularity: "week" | "month";
}

export interface DemandAnalyticsResult {
  totals: {
    requests: number;
    uniqueDemands: number;
    uniqueCustomers: number;
    potentialQuantity: number;
    confirmedInterest: number;
  };
  topProducts: {
    demandId: number;
    name: string;
    status: string;
    requests: number;
    uniqueCustomers: number;
    quantity: number;
  }[];
  topCategories: { categoryId: number | null; categoryName: string | null; requests: number }[];
  topBrands: { brandId: number | null; brandName: string | null; requests: number }[];
  byLocation: { locationId: number; locationName: string; requests: number; quantity: number }[];
  timeline: { bucket: string; requests: number; quantity: number }[];
  workflow: {
    new: number;
    underReview: number;
    approvedNotOrdered: number;
    orderedNotReceived: number;
    partiallyReceived: number;
    available: number;
    rejected: number;
    dismissed: number;
  };
  conversion: {
    everApproved: number;
    introduced: number;
    introducedRate: number;
    requestsBeforeIntroduction: number;
    interestedCustomers: number;
    customersWhoPurchased: number;
    requestToPurchaseRate: number;
    unitsReceived: number;
    unitsSold: number;
    revenue: number;
    cost: number;
    grossProfit: number;
    remainingStock: number;
    sellThroughRate: number;
    perProduct: {
      demandId: number;
      productName: string;
      requests: number;
      interestedCustomers: number;
      unitsReceived: number;
      unitsSold: number;
      revenue: number;
      cost: number;
      grossProfit: number;
      remainingStock: number;
      sellThroughRate: number;
    }[];
  };
}

const TOP_LIMIT = 10;
const PER_PRODUCT_LIMIT = 10;

export async function getDemandAnalytics(
  businessId: number,
  params: DemandAnalyticsParams,
): Promise<DemandAnalyticsResult> {
  const tz = await getBusinessTimezone(db, businessId);

  // ---- shared window/location predicates on the REQUESTS side ----------
  const requestFilters = [sql`r.business_id = ${businessId}`];
  if (params.dateFrom) {
    requestFilters.push(sql`r.created_at >= ${params.dateFrom}::date`);
  }
  if (params.dateTo) {
    requestFilters.push(
      sql`r.created_at < (${params.dateTo}::date + INTERVAL '1 day')`,
    );
  }
  if (params.locationId) {
    requestFilters.push(sql`r.location_id = ${params.locationId}`);
  }
  const requestWhere = sql.join(requestFilters, sql` AND `);

  // ---- totals ----------------------------------------------------------
  const totalsResult = await db.execute(sql`
    SELECT
      COUNT(*)::int AS requests,
      COUNT(DISTINCT r.demand_id)::int AS unique_demands,
      COUNT(DISTINCT r.customer_id)::int AS unique_customers,
      COALESCE(SUM(r.quantity), 0)::int AS potential_quantity,
      COUNT(*) FILTER (WHERE r.interest_status IN ('interested', 'wants_notification'))::int AS confirmed_interest
    FROM product_demand_requests r
    WHERE ${requestWhere}
  `);
  const totalsRow = (totalsResult.rows[0] ?? {}) as Record<string, number | null>;

  // ---- top products (windowed, grouped by demand) ----------------------
  const topProductsResult = await db.execute(sql`
    SELECT d.id AS demand_id, d.name, d.status,
           COUNT(*)::int AS requests,
           COUNT(DISTINCT r.customer_id)::int AS unique_customers,
           COALESCE(SUM(r.quantity), 0)::int AS quantity
    FROM product_demand_requests r
    JOIN product_demands d ON d.id = r.demand_id AND d.business_id = ${businessId}
    WHERE ${requestWhere} AND d.merged_into_id IS NULL
    GROUP BY d.id, d.name, d.status
    ORDER BY requests DESC, quantity DESC
    LIMIT ${TOP_LIMIT}
  `);

  // ---- top categories / brands ----------------------------------------
  const topCategoriesResult = await db.execute(sql`
    SELECT d.category_id, c.name AS category_name,
           COUNT(*)::int AS requests
    FROM product_demand_requests r
    JOIN product_demands d ON d.id = r.demand_id AND d.business_id = ${businessId}
    LEFT JOIN categories c ON c.id = d.category_id AND c.business_id = ${businessId}
    WHERE ${requestWhere} AND d.merged_into_id IS NULL
    GROUP BY d.category_id, c.name
    ORDER BY requests DESC
    LIMIT ${TOP_LIMIT}
  `);
  const topBrandsResult = await db.execute(sql`
    SELECT d.brand_id, b.name AS brand_name,
           COUNT(*)::int AS requests
    FROM product_demand_requests r
    JOIN product_demands d ON d.id = r.demand_id AND d.business_id = ${businessId}
    LEFT JOIN brands b ON b.id = d.brand_id AND b.business_id = ${businessId}
    WHERE ${requestWhere} AND d.merged_into_id IS NULL
    GROUP BY d.brand_id, b.name
    ORDER BY requests DESC
    LIMIT ${TOP_LIMIT}
  `);

  // ---- by location -----------------------------------------------------
  const byLocationResult = await db.execute(sql`
    SELECT r.location_id, l.name AS location_name,
           COUNT(*)::int AS requests,
           COALESCE(SUM(r.quantity), 0)::int AS quantity
    FROM product_demand_requests r
    LEFT JOIN locations l ON l.id = r.location_id AND l.business_id = ${businessId}
    WHERE ${requestWhere}
    GROUP BY r.location_id, l.name
    ORDER BY requests DESC
    LIMIT ${TOP_LIMIT}
  `);

  // ---- timeline (business-local week/month buckets) ---------------------
  const bucket =
    params.granularity === "month"
      ? sql`date_trunc('month', r.created_at AT TIME ZONE ${tz})`
      : sql`date_trunc('week', r.created_at AT TIME ZONE ${tz})`;
  const timelineResult = await db.execute(sql`
    SELECT to_char(${bucket}, 'YYYY-MM-DD') AS bucket,
           COUNT(*)::int AS requests,
           COALESCE(SUM(r.quantity), 0)::int AS quantity
    FROM product_demand_requests r
    WHERE ${requestWhere}
    GROUP BY 1
    ORDER BY bucket
  `);

  // ---- workflow funnel (current states, unwindowed) ---------------------
  const workflowResult = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE status = 'new')::int AS new,
      COUNT(*) FILTER (WHERE status = 'under_review')::int AS under_review,
      COUNT(*) FILTER (WHERE status = 'approved')::int AS approved_not_ordered,
      COUNT(*) FILTER (WHERE status = 'ordered')::int AS ordered_not_received,
      COUNT(*) FILTER (WHERE status = 'partially_received')::int AS partially_received,
      COUNT(*) FILTER (WHERE status = 'available')::int AS available,
      COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
      COUNT(*) FILTER (WHERE status = 'dismissed')::int AS dismissed
    FROM product_demands
    WHERE business_id = ${businessId} AND merged_into_id IS NULL
  `);
  const workflowRow = (workflowResult.rows[0] ?? {}) as Record<string, number>;

  // ---- conversion: introduced demands + actual sales --------------------
  const introducedRows = await db.execute(sql`
    SELECT d.id AS demand_id, d.name AS product_name, d.request_count,
         d.confirmed_interest_count, d.variant_id, d.product_id,
         COALESCE(r.requested_before, d.request_count)::int AS requests_before
    FROM product_demands d
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS requested_before
      FROM product_demand_requests rr
      WHERE rr.demand_id = d.id
    ) r ON true
    WHERE d.business_id = ${businessId}
      AND d.merged_into_id IS NULL
      AND d.product_id IS NOT NULL
      AND d.status IN ('partially_received', 'available')
    ORDER BY d.request_count DESC
    LIMIT ${PER_PRODUCT_LIMIT}
  `);
  const introduced = await db.execute(sql`
    SELECT COUNT(*)::int AS introduced,
           COUNT(*) FILTER (WHERE status IN ('approved','ordered','partially_received','available'))::int AS ever_approved
    FROM product_demands
    WHERE business_id = ${businessId}
      AND merged_into_id IS NULL
      AND product_id IS NOT NULL
  `);
  const conversionScope = (introduced.rows[0] ?? {}) as Record<string, number>;

  const variantIds: number[] = [];
  const variantByDemand = new Map<number, number>();
  for (const row of introducedRows.rows as Record<string, unknown>[]) {
    let variantId = Number(row.variant_id ?? 0);
    if (!variantId && row.product_id) {
      // Linked without an explicit variant → the product's default variant
      // (same resolution the detail endpoint uses).
      const [defaultVariant] = await db.execute(sql`
        SELECT id FROM product_variants
        WHERE business_id = ${businessId} AND product_id = ${row.product_id} AND is_default = true
        LIMIT 1
      `).then((r) => r.rows as { id: number }[]);
      variantId = defaultVariant?.id ?? 0;
    }
    if (variantId) {
      variantIds.push(variantId);
      variantByDemand.set(Number(row.demand_id), variantId);
    }
  }

  // Units actually received, attributed to the demand's own purchase.
  const receivedRows = variantIds.length
    ? await db.execute(sql`
        SELECT d.id AS demand_id, COALESCE(SUM(pi.received_quantity), 0)::float8 AS received
        FROM product_demands d
        JOIN purchases p ON p.id = d.linked_purchase_id AND p.business_id = ${businessId}
        JOIN purchase_items pi ON pi.purchase_id = p.id AND pi.business_id = ${businessId}
        WHERE d.business_id = ${businessId} AND d.id IN (${sql.join(
          introducedRows.rows.map((r) => sql`${r.demand_id}`),
          sql`, `,
        )})
        GROUP BY d.id
      `)
    : { rows: [] as Record<string, unknown>[] };
  const receivedByDemand = new Map<number, number>();
  for (const row of receivedRows.rows as Record<string, unknown>[]) {
    receivedByDemand.set(Number(row.demand_id), Number(row.received));
  }

  // Actual sales per variant — refund netting copies the reports formulas.
  // Window applies to the ORIGINAL sale; refunds attribute back to it.
  const salesFilters = [
    sql`s.business_id = ${businessId}`,
    sql`s.status IN ('completed', 'refunded')`,
  ];
  if (params.dateFrom) {
    salesFilters.push(sql`s.created_at >= ${params.dateFrom}::date`);
  }
  if (params.dateTo) {
    salesFilters.push(sql`s.created_at < (${params.dateTo}::date + INTERVAL '1 day')`);
  }
  if (params.locationId) {
    salesFilters.push(sql`s.location_id = ${params.locationId}`);
  }
  const salesAgg = variantIds.length
    ? await db.execute(sql`
        WITH refund_agg AS (
          SELECT sri.sale_item_id,
                 SUM(sri.quantity)::float8 AS refunded_qty,
                 SUM(sri.refund_total)::float8 AS refunded_money
          FROM sale_refund_items sri
          GROUP BY sri.sale_item_id
        ),
        restock_agg AS (
          SELECT sri.sale_item_id,
                 SUM(si.cost_at_sale * sri.quantity)::float8 AS restocked_cost
          FROM sale_refund_items sri
          JOIN sale_refunds sr ON sr.id = sri.refund_id AND sr.status = 'restock'
          JOIN sale_items si ON si.id = sri.sale_item_id
          GROUP BY sri.sale_item_id
        )
        SELECT si.variant_id,
               SUM(si.quantity)::float8 AS qty,
               SUM(si.selling_price * si.quantity)::float8 AS gross,
               COALESCE(SUM(ra.refunded_qty), 0)::float8 AS refunded_qty,
               COALESCE(SUM(ra.refunded_money), 0)::float8 AS refunded_money,
               COALESCE(SUM(st.restocked_cost), 0)::float8 AS restocked_cost,
               SUM(si.cost_at_sale * (si.quantity - COALESCE(ra.refunded_qty, 0)))::float8 AS net_cost
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id AND s.business_id = ${businessId}
          AND s.status IN ('completed', 'refunded')
        LEFT JOIN refund_agg ra ON ra.sale_item_id = si.id
        LEFT JOIN restock_agg st ON st.sale_item_id = si.id
        WHERE si.business_id = ${businessId}
          AND si.variant_id IN (${sql.join(variantIds.map((id) => sql`${id}`), sql`, `)})
          AND ${sql.join(salesFilters, sql` AND `)}
        GROUP BY si.variant_id
      `)
    : { rows: [] as Record<string, unknown>[] };
  const salesByVariant = new Map<number, Record<string, number>>();
  for (const row of salesAgg.rows as Record<string, unknown>[]) {
    salesByVariant.set(Number(row.variant_id), {
      qty: Number(row.qty),
      gross: Number(row.gross),
      refundedQty: Number(row.refunded_qty),
      refundedMoney: Number(row.refunded_money),
      restockedCost: Number(row.restocked_cost),
      netCost: Number(row.net_cost),
    });
  }

  // Remaining stock per variant.
  const stockAgg = variantIds.length
    ? await db.execute(sql`
        SELECT variant_id, COALESCE(SUM(quantity), 0)::float8 AS remaining
        FROM inventory_stock
        WHERE business_id = ${businessId} AND variant_id IN (${sql.join(variantIds.map((id) => sql`${id}`), sql`, `)})
        GROUP BY variant_id
      `)
    : { rows: [] as Record<string, unknown>[] };
  const stockByVariant = new Map<number, number>();
  for (const row of stockAgg.rows as Record<string, unknown>[]) {
    stockByVariant.set(Number(row.variant_id), Number(row.remaining));
  }

  // Distinct purchasers per variant (for request→purchase conversion).
  const purchasersAgg = variantIds.length
    ? await db.execute(sql`
        SELECT si.variant_id, s.customer_id
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id AND s.business_id = ${businessId}
        WHERE si.business_id = ${businessId}
          AND si.variant_id IN (${sql.join(variantIds.map((id) => sql`${id}`), sql`, `)})
          AND s.status = 'completed'
          AND s.customer_id IS NOT NULL
        GROUP BY si.variant_id, s.customer_id
      `)
    : { rows: [] as Record<string, unknown>[] };
  const purchasersByVariant = new Map<number, Set<number>>();
  for (const row of purchasersAgg.rows as Record<string, unknown>[]) {
    const set = purchasersByVariant.get(Number(row.variant_id)) ?? new Set<number>();
    set.add(Number(row.customer_id));
    purchasersByVariant.set(Number(row.variant_id), set);
  }

  // Interested customers per demand (with a customer record — anonymous
  // walk-ins have no id to match purchases against).
  const demandIds = introducedRows.rows.map((r) => Number(r.demand_id));
  const interestedAgg = demandIds.length
    ? await db.execute(sql`
        SELECT demand_id, customer_id
        FROM product_demand_requests
        WHERE business_id = ${businessId}
          AND demand_id IN (${sql.join(
            demandIds.map((id) => sql`${id}`),
            sql`, `,
          )})
          AND customer_id IS NOT NULL
          AND interest_status IN ('interested', 'wants_notification')
        GROUP BY demand_id, customer_id
      `)
    : { rows: [] as Record<string, unknown>[] };
  const interestedByDemand = new Map<number, Set<number>>();
  for (const row of interestedAgg.rows as Record<string, unknown>[]) {
    const set = interestedByDemand.get(Number(row.demand_id)) ?? new Set<number>();
    set.add(Number(row.customer_id));
    interestedByDemand.set(Number(row.demand_id), set);
  }

  // ---- assemble per-product + totals ------------------------------------
  let unitsReceivedTotal = 0;
  let unitsSoldTotal = 0;
  let revenueTotal = 0;
  let costTotal = 0;
  let restockedCostTotal = 0;
  let remainingStockTotal = 0;
  let interestedTotal = 0;
  let requestsBeforeTotal = 0;

  const perProduct = (introducedRows.rows as Record<string, unknown>[]).map(
    (row) => {
      const demandId = Number(row.demand_id);
      const variantId = variantByDemand.get(demandId) ?? 0;
      const sales = salesByVariant.get(variantId);
      const unitsReceived = receivedByDemand.get(demandId) ?? 0;
      const unitsSold = Math.max(
        (sales?.qty ?? 0) - (sales?.refundedQty ?? 0),
        0,
      );
      // Verified reports netting: revenue nets refunded money; COGS is the
      // cost of units actually kept sold (SQL-computed); restocked refunds
      // return goods worth cost back to inventory (added back to profit,
      // matching getProductSalesReport).
      const revenue = (sales?.gross ?? 0) - (sales?.refundedMoney ?? 0);
      const cost = sales?.netCost ?? 0;
      const grossProfit = revenue - cost + (sales?.restockedCost ?? 0);
      const remainingStock = stockByVariant.get(variantId) ?? 0;
      const interested = interestedByDemand.get(demandId)?.size ?? 0;
      const sellThrough = unitsReceived > 0 ? unitsSold / unitsReceived : 0;

      unitsReceivedTotal += unitsReceived;
      unitsSoldTotal += unitsSold;
      revenueTotal += revenue;
      costTotal += cost;
      restockedCostTotal += sales?.restockedCost ?? 0;
      remainingStockTotal += remainingStock;
      interestedTotal += interested;
      requestsBeforeTotal += Number(row.requests_before ?? 0);

      return {
        demandId,
        productName: String(row.product_name),
        requests: Number(row.request_count ?? 0),
        interestedCustomers: interested,
        unitsReceived,
        unitsSold,
        revenue,
        cost,
        grossProfit,
        remainingStock,
        sellThroughRate: sellThrough,
      };
    },
  );

  // request→purchase rollup: distinct interested customers who purchased.
  let purchaseMatches = 0;
  for (const row of introducedRows.rows as Record<string, unknown>[]) {
    const demandId = Number(row.demand_id);
    const variantId = variantByDemand.get(demandId) ?? 0;
    const purchasers = purchasersByVariant.get(variantId) ?? new Set<number>();
    const interested = interestedByDemand.get(demandId) ?? new Set<number>();
    for (const customerId of interested) {
      if (purchasers.has(customerId)) purchaseMatches += 1;
    }
  }

  const everApproved = Number(conversionScope.ever_approved ?? 0);
  const introducedCount = Number(conversionScope.introduced ?? 0);

  return {
    totals: {
      requests: Number(totalsRow.requests ?? 0),
      uniqueDemands: Number(totalsRow.unique_demands ?? 0),
      uniqueCustomers: Number(totalsRow.unique_customers ?? 0),
      potentialQuantity: Number(totalsRow.potential_quantity ?? 0),
      confirmedInterest: Number(totalsRow.confirmed_interest ?? 0),
    },
    topProducts: (
      topProductsResult.rows as Record<string, unknown>[]
    ).map((row) => ({
      demandId: Number(row.demand_id),
      name: String(row.name),
      status: String(row.status),
      requests: Number(row.requests),
      uniqueCustomers: Number(row.unique_customers),
      quantity: Number(row.quantity),
    })),
    topCategories: (topCategoriesResult.rows as Record<string, unknown>[]).map(
      (row) => ({
        categoryId: row.category_id === null ? null : Number(row.category_id),
        categoryName: row.category_name === null ? null : String(row.category_name),
        requests: Number(row.requests),
      }),
    ),
    topBrands: (topBrandsResult.rows as Record<string, unknown>[]).map((row) => ({
      brandId: row.brand_id === null ? null : Number(row.brand_id),
      brandName: row.brand_name === null ? null : String(row.brand_name),
      requests: Number(row.requests),
    })),
    byLocation: (byLocationResult.rows as Record<string, unknown>[]).map(
      (row) => ({
        locationId: Number(row.location_id),
        locationName: row.location_name === null ? "—" : String(row.location_name),
        requests: Number(row.requests),
        quantity: Number(row.quantity),
      }),
    ),
    timeline: (timelineResult.rows as Record<string, unknown>[]).map((row) => ({
      bucket: String(row.bucket),
      requests: Number(row.requests),
      quantity: Number(row.quantity),
    })),
    workflow: {
      new: Number(workflowRow.new ?? 0),
      underReview: Number(workflowRow.under_review ?? 0),
      approvedNotOrdered: Number(workflowRow.approved_not_ordered ?? 0),
      orderedNotReceived: Number(workflowRow.ordered_not_received ?? 0),
      partiallyReceived: Number(workflowRow.partially_received ?? 0),
      available: Number(workflowRow.available ?? 0),
      rejected: Number(workflowRow.rejected ?? 0),
      dismissed: Number(workflowRow.dismissed ?? 0),
    },
    conversion: {
      everApproved,
      introduced: introducedCount,
      introducedRate: everApproved > 0 ? introducedCount / everApproved : 0,
      requestsBeforeIntroduction: requestsBeforeTotal,
      interestedCustomers: interestedTotal,
      customersWhoPurchased: purchaseMatches,
      requestToPurchaseRate:
        interestedTotal > 0 ? purchaseMatches / interestedTotal : 0,
      unitsReceived: unitsReceivedTotal,
      unitsSold: unitsSoldTotal,
      revenue: revenueTotal,
      cost: costTotal,
      // Same restock add-back as the per-product rows: a restocked refund
      // returns goods worth cost to inventory, so it adds back to profit.
      grossProfit: revenueTotal - costTotal + restockedCostTotal,
      remainingStock: remainingStockTotal,
      sellThroughRate:
        unitsReceivedTotal > 0 ? unitsSoldTotal / unitsReceivedTotal : 0,
      perProduct: perProduct.map((p) => ({
        demandId: p.demandId,
        productName: p.productName,
        requests: p.requests,
        interestedCustomers: p.interestedCustomers,
        unitsReceived: p.unitsReceived,
        unitsSold: p.unitsSold,
        revenue: p.revenue,
        cost: p.cost,
        grossProfit: p.grossProfit,
        remainingStock: p.remainingStock,
        sellThroughRate: p.sellThroughRate,
      })),
    },
  };
}
