import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import type { DbLike } from "../../services/audit.js";
import { BadRequestError } from "../../utils/handleError.js";
import { supplierLedgerFacts } from "../dueManagement/supplierLedgerFacts.js";
import { addCalendarDays, readSupplierDelivery } from "./supplierDelivery.service.js";
import { getSupplierContext, readSupplierFinance, supplierFinancialFacts } from "./supplierFinance.service.js";
import { readQuality, readScoreSettings } from "./supplierScorecard.service.js";

export type IntelligenceScope = { businessId: number; locationId: number };
export type IntelligenceAccess = { ledger: boolean; issues: boolean };
export type DateFilter = { from?: string | undefined; to?: string | undefined };

export async function intelligencePeriod(tx: DbLike, { businessId }: IntelligenceScope, filter: DateFilter, days = 90) {
  const { rows: [business] } = await tx.execute<{ today: string; currency: string }>(sql`
    SELECT (statement_timestamp() AT TIME ZONE timezone)::date::text AS today, currency
    FROM businesses WHERE id=${businessId}
  `);
  const to = filter.to ?? business!.today;
  const from = filter.from ?? addCalendarDays(to, 1 - days);
  if (from > to || to > business!.today || addCalendarDays(from, 365) <= to) {
    throw new BadRequestError("Choose a period of up to 365 days ending on or before today.");
  }
  return { from, to, today: business!.today, currency: business!.currency };
}

export async function spendReport(tx: DbLike, scope: IntelligenceScope, period: Awaited<ReturnType<typeof intelligencePeriod>>, supplierId?: number) {
  const { businessId, locationId } = scope;
  const { from, to, currency } = period;
  const { rows: [result] } = await tx.execute<{
    netPurchases: string; orders: number; excludedCurrencyOrders: number;
    monthly: { month: string; amount: string }[];
    suppliers: { id: number; name: string; amount: string; orders: number; share: number | null }[];
  }>(sql`
    ${supplierLedgerFacts(businessId, { locationId, ...(supplierId === undefined ? {} : { supplierId }) })},
    calendar AS (SELECT timezone FROM businesses WHERE id=${businessId}),
    activity AS (
      SELECT p.id, p.supplier_id, p.currency, e.kind, e.amount, (e.event_at AT TIME ZONE c.timezone)::date AS day
      FROM supplier_events e JOIN scoped_purchases p ON p.id=e.purchase_id
      CROSS JOIN calendar c
      WHERE p.status='received' AND p.supplier_id IS NOT NULL
        AND e.kind IN ('purchase','return','cancellation')
        AND e.event_at >= (${from}::date::timestamp AT TIME ZONE c.timezone)
        AND e.event_at < LEAST(statement_timestamp(), (${to}::date+1)::timestamp AT TIME ZONE c.timezone)
    ), base AS (SELECT * FROM activity WHERE currency=${currency}),
    months AS (
      SELECT to_char(day,'YYYY-MM') AS month,SUM(amount)::text AS amount FROM base GROUP BY 1
    ), by_supplier AS (
      SELECT s.id,s.name,SUM(e.amount) AS net,COUNT(DISTINCT e.id) FILTER(WHERE e.kind='purchase')::int AS orders
      FROM base e JOIN suppliers s ON s.id=e.supplier_id AND s.business_id=${businessId} GROUP BY s.id,s.name
    ), totals AS (
      SELECT COALESCE(SUM(amount),0) AS total,COUNT(DISTINCT id) FILTER(WHERE kind='purchase')::int AS orders FROM base
    ), suppliers AS (
      SELECT id,name,net::text AS amount,by_supplier.orders,
        CASE WHEN total>0 THEN ROUND(100*net/total,2)::float8 END AS share,net
      FROM by_supplier CROSS JOIN totals ORDER BY net DESC,id LIMIT 50
    )
    SELECT total::text AS "netPurchases",orders,
      (SELECT COUNT(DISTINCT id)::int FROM activity WHERE currency IS DISTINCT FROM ${currency}) AS "excludedCurrencyOrders",
      COALESCE((SELECT jsonb_agg(to_jsonb(months) ORDER BY month) FROM months),'[]'::jsonb) AS monthly,
      COALESCE((SELECT jsonb_agg(to_jsonb(suppliers)-'net' ORDER BY net DESC,id) FROM suppliers),'[]'::jsonb) AS suppliers
    FROM totals
  `);
  return result!;
}

async function currentPayables(tx: DbLike, scope: IntelligenceScope, today: string, currency: string) {
  const { rows } = await tx.execute<{ bucket: string; amount: string; orders: number }>(sql`
    ${supplierFinancialFacts(scope, false)}, aging AS (
      SELECT CASE WHEN status='ordered' THEN 'ordered' WHEN aging_gap IS NOT NULL THEN 'unaged'
        WHEN due_date>=${today}::date THEN 'current'
        WHEN ${today}::date-due_date<=30 THEN '1–30 days'
        WHEN ${today}::date-due_date<=60 THEN '31–60 days'
        WHEN ${today}::date-due_date<=90 THEN '61–90 days' ELSE '91+ days' END AS bucket,balance
      FROM obligations WHERE supplier_id IS NOT NULL AND currency=${currency} AND balance>0
    )
    SELECT bucket,ROUND(SUM(balance),2)::text AS amount,COUNT(*)::int AS orders FROM aging GROUP BY bucket
    ORDER BY CASE bucket WHEN 'current' THEN 1 WHEN '1–30 days' THEN 2 WHEN '31–60 days' THEN 3
      WHEN '61–90 days' THEN 4 WHEN '91+ days' THEN 5 WHEN 'unaged' THEN 6 ELSE 7 END
  `);
  const buckets = rows.filter(({ bucket }) => bucket !== "ordered");
  const sum = (values: typeof rows) => values.reduce((total, row) => total + BigInt(row.amount.replace(".", "")), 0n);
  const amount = (values: typeof rows) => Number(sum(values)) / 100;
  return { buckets, outstanding: amount(buckets), overdue: amount(buckets.filter(({ bucket }) => bucket.includes("days"))),
    ordered: amount(rows.filter(({ bucket }) => bucket === "ordered")) };
}

async function branchSummary(tx: DbLike, { businessId, locationId }: IntelligenceScope,
  period: Awaited<ReturnType<typeof intelligencePeriod>>, access: IntelligenceAccess,
) {
  const { rows: [row] } = await tx.execute<{
    activeSuppliers: number; preferredSuppliers: number; highRiskSuppliers: number; openIssues: number | null;
    issueMonths: { month: string; opened: number; closed: number }[] | null;
    trackedReceipts: number; inspectedReceipts: number; verifiedInspected: number; supplierDefects: number;
    expiring: { requestId: number; supplierId: number; name: string; validThrough: string }[];
    scores: { supplierId: number; name: string; capturedOn: string; score: number | null; confidence: string; from: string; to: string }[];
  }>(sql`
    WITH active AS (
      SELECT id FROM suppliers s WHERE s.business_id=${businessId} AND s.status='active'
        AND (NOT EXISTS(SELECT 1 FROM supplier_service_locations sl WHERE sl.supplier_id=s.id AND sl.business_id=s.business_id)
          OR EXISTS(SELECT 1 FROM supplier_service_locations sl WHERE sl.supplier_id=s.id AND sl.business_id=s.business_id AND sl.location_id=${locationId}))
    ), quality AS (
      SELECT COUNT(*)::int AS receipts,COUNT(q.id)::int AS inspected_receipts,
        COALESCE(SUM(q.inspected_quantity-q.unattributed_defects),0)::float8 AS verified_inspected,
        COALESCE(SUM(q.supplier_defects),0)::float8 AS supplier_defects
      FROM purchase_receiving_records r JOIN businesses b ON b.id=r.business_id
      LEFT JOIN LATERAL (
        SELECT id,inspected_quantity,unattributed_defects,supplier_defects FROM supplier_quality_reviews
        WHERE business_id=r.business_id AND receipt_id=r.id ORDER BY revision DESC LIMIT 1
      ) q ON true
      WHERE r.business_id=${businessId} AND r.location_id=${locationId} AND r.delivered_quantity>0
        AND r.created_at >= (${period.from}::date::timestamp AT TIME ZONE b.timezone)
        AND r.created_at < LEAST(statement_timestamp(),(${period.to}::date+1)::timestamp AT TIME ZONE b.timezone)
    ), expiring AS (
      SELECT q.request_id AS "requestId",q.supplier_id AS "supplierId",q.supplier_name AS name,
        v.terms->>'validThrough' AS "validThrough"
      FROM supplier_quotations q JOIN supplier_quotation_revisions v
        ON v.quotation_id=q.id AND v.business_id=q.business_id AND v.location_id=q.location_id AND v.version=q.version
      WHERE q.business_id=${businessId} AND q.location_id=${locationId} AND q.status IN ('received','under_review','accepted')
        AND v.terms->>'validThrough' BETWEEN ${period.today} AND ${addCalendarDays(period.today, 7)}
      ORDER BY "validThrough",q.id LIMIT 8
    ), scores AS (
      SELECT DISTINCT ON(ss.supplier_id) ss.supplier_id AS "supplierId",s.name,ss.captured_on::text AS "capturedOn",
        ss.period_from::text AS "from",ss.period_to::text AS "to",
        (ss.evidence#>>'{score,score}')::float8 AS score,ss.evidence#>>'{score,confidence}' AS confidence
      FROM supplier_score_snapshots ss JOIN suppliers s ON s.id=ss.supplier_id AND s.business_id=ss.business_id
      WHERE ss.business_id=${businessId} AND ss.location_id=${locationId} AND ss.captured_on<=${period.to}::date
      ORDER BY ss.supplier_id,ss.id DESC LIMIT 50
    )
    SELECT (SELECT COUNT(*)::int FROM active) AS "activeSuppliers",
      (SELECT COUNT(DISTINCT p.supplier_id)::int FROM preferred_suppliers p JOIN active a ON a.id=p.supplier_id
        WHERE p.business_id=${businessId} AND (p.location_id=${locationId} OR p.location_id IS NULL)) AS "preferredSuppliers",
      (SELECT COUNT(DISTINCT payload->>'supplierId')::int FROM notifications
        WHERE business_id=${businessId} AND kind='supplier_risk' AND severity IN ('warning','critical')
        AND payload->>'locationId'=${String(locationId)} AND created_at>=statement_timestamp()-interval '30 days') AS "highRiskSuppliers",
      ${access.issues ? sql`(SELECT COUNT(*)::int FROM supplier_issues WHERE business_id=${businessId}
        AND location_id=${locationId} AND closed_at IS NULL)` : sql`NULL::int`} AS "openIssues",
      ${access.issues ? sql`(SELECT COALESCE(jsonb_agg(months ORDER BY month),'[]'::jsonb) FROM (
        SELECT to_char(e.day,'YYYY-MM') AS month,COUNT(*) FILTER(WHERE NOT e.closed)::int AS opened,
          COUNT(*) FILTER(WHERE e.closed)::int AS closed
        FROM supplier_issues i JOIN businesses b ON b.id=i.business_id
        CROSS JOIN LATERAL (VALUES ((i.created_at AT TIME ZONE b.timezone)::date,false),
          ((i.closed_at AT TIME ZONE b.timezone)::date,true)) e(day,closed)
        WHERE i.business_id=${businessId} AND i.location_id=${locationId} AND e.day BETWEEN ${period.from}::date AND ${period.to}::date
        GROUP BY 1
      ) months)` : sql`NULL::jsonb`} AS "issueMonths",
      receipts AS "trackedReceipts",inspected_receipts AS "inspectedReceipts",verified_inspected AS "verifiedInspected",supplier_defects AS "supplierDefects",
      COALESCE((SELECT jsonb_agg(expiring ORDER BY "validThrough","requestId") FROM expiring),'[]'::jsonb) AS expiring,
      COALESCE((SELECT jsonb_agg(scores ORDER BY "capturedOn" DESC,"supplierId") FROM scores),'[]'::jsonb) AS scores
    FROM quality
  `);
  return { ...row!, defectRate: row!.verifiedInspected > 0 ? row!.supplierDefects * 100 / row!.verifiedInspected : null };
}

export function supplierIntelligenceDashboard(scope: IntelligenceScope, filter: DateFilter, access: IntelligenceAccess) {
  return db.transaction(async (tx) => {
    const period = await intelligencePeriod(tx, scope, filter);
    const settings = await readScoreSettings(tx, scope.businessId);
    const spend = await spendReport(tx, scope, period);
    const branch = await branchSummary(tx, scope, period, access);
    const payables = await (access.ledger ? currentPayables(tx, scope, period.today, period.currency) : null);
    const delivery = await readSupplierDelivery(tx, scope, period, settings.lateToleranceDays, 300);
    const { eligibleCompleted, onTimeRate, otifRate, sampleLimited, ordersInPeriod, overdueOpen, recentOrders } = delivery;
    return { period, spend, branch, payables, delivery: { eligibleCompleted, onTimeRate, otifRate, sampleLimited, ordersInPeriod,
      overdueOpen, overdue: recentOrders.filter((order) => order.overdue).slice(0, 6).map(({ purchaseId, purchaseOrderNumber, originalPromise }) =>
        ({ purchaseId, purchaseOrderNumber, promisedDate: originalPromise })) } };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function supplierNegotiationReport(scope: IntelligenceScope & { supplierId: number }, filter: DateFilter,
  access: IntelligenceAccess, reductionPercent: number,
) {
  return db.transaction(async (tx) => {
    const supplier = await getSupplierContext(tx, scope);
    const period = await intelligencePeriod(tx, scope, filter, 365);
    const settings = await readScoreSettings(tx, scope.businessId);
    const { businessId, locationId, supplierId } = scope;
    const spend = await spendReport(tx, scope, period, supplierId);
    const delivery = await readSupplierDelivery(tx, scope, period, settings.lateToleranceDays);
    const quality = await readQuality(tx, scope, period);
    const finance = await (access.ledger ? readSupplierFinance(tx, scope, false) : null);
    const scores = await tx.execute<{ day: string; score: number | null; delivery: number | null; quality: number | null }>(sql`
        SELECT captured_on::text AS day,(evidence#>>'{score,score}')::float8 AS score,
          (evidence#>>'{delivery,onTimeRate}')::float8 AS delivery,
          (evidence#>>'{quality,meanVariantDefectRate}')::float8 AS quality
        FROM (
          SELECT DISTINCT ON (captured_on) id,captured_on,evidence FROM supplier_score_snapshots
          WHERE business_id=${businessId} AND location_id=${locationId} AND supplier_id=${supplierId}
            AND captured_on BETWEEN ${period.from}::date AND ${period.to}::date
          ORDER BY captured_on DESC,id DESC LIMIT 24
        ) points ORDER BY day
      `);
    const profile = await tx.execute<{ variantId: number; name: string; sku: string; quantity: number; returns: number; unitPrice: string | null;
        rejected: number; dated: number; shelfDays: number | null; shortDated: number; expiredOnArrival: number }>(sql`
        WITH receipts AS (
          SELECT r.id,r.variant_id,r.accepted_quantity,r.rejected_quantity,r.unit_cost,r.purchase_item_id,
            (r.created_at AT TIME ZONE b.timezone)::date AS received_on
          FROM purchase_receiving_records r JOIN purchases p ON p.id=r.purchase_id AND p.business_id=r.business_id
          JOIN businesses b ON b.id=r.business_id
          WHERE r.business_id=${businessId} AND r.location_id=${locationId} AND p.supplier_id=${supplierId}
            AND r.currency=${period.currency} AND r.accepted_quantity<'Infinity'::numeric AND r.rejected_quantity<'Infinity'::numeric
            AND r.created_at >= (${period.from}::date::timestamp AT TIME ZONE b.timezone)
            AND r.created_at < LEAST(statement_timestamp(),(${period.to}::date+1)::timestamp AT TIME ZONE b.timezone)
        ), inbound AS (
          SELECT variant_id,SUM(accepted_quantity) AS quantity,SUM(rejected_quantity) AS rejected,
            ROUND(SUM(accepted_quantity*unit_cost)/NULLIF(SUM(accepted_quantity),0),6) AS price
          FROM receipts GROUP BY variant_id
        ), receipt_layers AS (
          SELECT r.variant_id,r.accepted_quantity,l.quantity_received AS units,l.expiry_date-r.received_on AS days,
            SUM(l.quantity_received) OVER (PARTITION BY r.id) AS linked
          FROM receipts r JOIN inventory_batches l ON l.receiving_record_id=r.id AND l.business_id=${businessId}
            AND l.location_id=${locationId} AND l.variant_id=r.variant_id AND l.purchase_item_id=r.purchase_item_id
        ), shelf AS (
          SELECT variant_id,SUM(units) AS dated,SUM(days*units)/SUM(units) AS average_days,
            SUM(units) FILTER (WHERE days BETWEEN 0 AND 30) AS short_dated,
            SUM(units) FILTER (WHERE days<0) AS expired
          FROM receipt_layers WHERE days IS NOT NULL AND units>0 AND abs(linked-accepted_quantity)<=1e-8
          GROUP BY variant_id
        ), returns AS (
          SELECT i.variant_id, SUM(ri.quantity) AS quantity FROM purchase_return_items ri
          JOIN purchase_returns r ON r.id=ri.purchase_return_id AND r.business_id=ri.business_id
          JOIN purchase_items i ON i.id=ri.purchase_item_id AND i.business_id=ri.business_id
          JOIN purchases po ON po.id=r.purchase_id AND po.business_id=r.business_id AND po.currency=${period.currency}
          JOIN businesses b ON b.id=r.business_id
          WHERE r.business_id=${businessId} AND r.location_id=${locationId} AND r.supplier_id=${supplierId} AND r.status='completed'
            AND (r.return_date AT TIME ZONE 'UTC' AT TIME ZONE b.timezone)::date BETWEEN ${period.from}::date AND ${period.to}::date
          GROUP BY i.variant_id
        )
        SELECT d.variant_id AS "variantId",p.name,v.sku,d.quantity::float8,COALESCE(r.quantity,0)::float8 AS returns,d.price::text AS "unitPrice",
          d.rejected::float8,COALESCE(s.dated,0) AS dated,ROUND(s.average_days::numeric,1)::float8 AS "shelfDays",
          COALESCE(s.short_dated,0) AS "shortDated",COALESCE(s.expired,0) AS "expiredOnArrival"
        FROM inbound d JOIN product_variants v ON v.id=d.variant_id AND v.business_id=${businessId}
        JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
        LEFT JOIN shelf s ON s.variant_id=d.variant_id
        LEFT JOIN returns r ON r.variant_id=d.variant_id ORDER BY d.quantity DESC,v.id LIMIT 50
      `);
    const projection = await tx.execute<{ savings: string }>(sql`
      SELECT ROUND(GREATEST(0,${spend.netPurchases}::numeric)*${reductionPercent}::numeric/100,2)::text AS savings
    `);
    return { supplierId, supplierName: supplier.name, period, spend, delivery, quality, finance, scores: scores.rows, variants: profile.rows,
      scenario: { reductionPercent, savings: projection.rows[0]!.savings } };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
