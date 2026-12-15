import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";
import { supplierLedgerFacts } from "../dueManagement/supplierLedgerFacts.js";
import type { SupplierScope } from "./supplierFinance.service.js";

export async function readSupplierDependency(tx: DbLike, scope: SupplierScope, period: { from: string; to: string; today: string }, currency: string) {
  const { businessId, locationId, supplierId } = scope;
  const { from, to, today } = period;
  const { rows: [spend] } = await tx.execute<{
    supplierSpend: number; totalSpend: number; share: number | null; topShare: number | null; topThreeShare: number | null;
    sampleOrders: number; supplierOrders: number; excludedCurrencyOrders: number;
  }>(sql`
    ${supplierLedgerFacts(businessId, { locationId })}, boundary AS (
      SELECT timezone,least(statement_timestamp(),(${to}::date+1)::timestamp AT TIME ZONE timezone) AS cutoff
      FROM businesses WHERE id=${businessId}
    ), candidates AS (
      SELECT p.id,p.supplier_id,p.currency,b.cutoff
      FROM scoped_purchases p CROSS JOIN boundary b
      WHERE p.status='received' AND p.supplier_id IS NOT NULL
        AND (p.purchase_date AT TIME ZONE 'UTC' AT TIME ZONE b.timezone)::date BETWEEN ${from}::date AND ${to}::date
        AND EXISTS (SELECT 1 FROM purchase_items i WHERE i.business_id=p.business_id AND i.purchase_id=p.id AND i.received_quantity>0)
        AND NOT EXISTS (SELECT 1 FROM purchase_receiving_records r WHERE r.business_id=p.business_id AND r.purchase_id=p.id
          AND r.accepted_quantity>0 AND r.created_at>=b.cutoff)
        AND NOT EXISTS (SELECT 1 FROM supplier_events e WHERE e.purchase_id=p.id AND e.kind='cancellation' AND e.event_at>=b.cutoff)
    ), orders AS (
      SELECT c.id,c.supplier_id,c.currency,SUM(e.amount) AS net
      FROM candidates c JOIN supplier_events e ON e.purchase_id=c.id
      WHERE e.kind IN ('purchase','return','cancellation') AND e.event_at<c.cutoff
      GROUP BY c.id,c.supplier_id,c.currency
    ), by_supplier AS (
      SELECT supplier_id,SUM(net) AS spend,COUNT(*)::int AS orders FROM orders WHERE currency=${currency}
      GROUP BY supplier_id HAVING SUM(net)>0
    ), amounts AS (
      SELECT COALESCE(SUM(spend),0) AS total,
        COALESCE(SUM(spend) FILTER(WHERE supplier_id=${supplierId}),0) AS focus,
        COALESCE(SUM(orders),0)::int AS sample_orders,
        COALESCE(SUM(orders) FILTER(WHERE supplier_id=${supplierId}),0)::int AS supplier_orders,
        MAX(spend) AS largest FROM by_supplier
    )
    SELECT focus::float8 AS "supplierSpend",total::float8 AS "totalSpend",
      ROUND(100*focus/NULLIF(total,0),2)::float8 AS share,ROUND(100*largest/NULLIF(total,0),2)::float8 AS "topShare",
      ROUND(100*(SELECT SUM(spend) FROM (SELECT spend FROM by_supplier ORDER BY spend DESC LIMIT 3) top_three)/NULLIF(total,0),2)::float8 AS "topThreeShare",
      sample_orders AS "sampleOrders",supplier_orders AS "supplierOrders",
      (SELECT COUNT(*) FROM orders WHERE currency IS DISTINCT FROM ${currency})::int AS "excludedCurrencyOrders"
    FROM amounts
  `);
  const { rows: sourcing } = await tx.execute<{
    variantId: number; name: string; sku: string; critical: boolean; activeSources: number; verifiedBackups: number;
    focalEligible: boolean; leadTimeDays: number | null;
    backups: { supplierId: number; name: string; availability: string; verified: boolean; checkedOn: string | null }[];
    exposed: number; single_source: number; no_backup: number;
  }>(sql`
    WITH variants AS (
      SELECT sp.variant_id FROM supplier_products sp WHERE sp.business_id=${businessId} AND sp.supplier_id=${supplierId}
      UNION
      SELECT i.variant_id FROM purchase_items i
      JOIN purchases p ON p.id=i.purchase_id AND p.business_id=i.business_id AND p.supplier_id=${supplierId}
      JOIN businesses b ON b.id=p.business_id
      WHERE i.business_id=${businessId} AND p.location_id=${locationId} AND i.received_quantity>0
        AND (p.purchase_date AT TIME ZONE 'UTC' AT TIME ZONE b.timezone)::date BETWEEN ${from}::date AND ${to}::date
    ), sources AS (
      SELECT sp.variant_id,sp.supplier_id,s.name,sp.availability,sp.availability_checked_on,
        sp.availability='available' AND sp.availability_checked_on BETWEEN ${today}::date-30 AND ${today}::date
          AND EXISTS (SELECT 1 FROM supplier_service_locations covered
            WHERE covered.business_id=sp.business_id AND covered.supplier_id=s.id AND covered.location_id=${locationId})
          AND EXISTS (SELECT 1 FROM supplier_purchase_units offer
            LEFT JOIN product_unit_conversions u ON u.id=offer.uom_conversion_id AND u.business_id=offer.business_id
            WHERE offer.supplier_product_id=sp.id AND offer.business_id=sp.business_id
              AND offer.quoted_price IS NOT NULL AND offer.quoted_on<=${today}::date AND offer.valid_through>=${today}::date
              AND offer.currency=${currency}
              AND (offer.uom_conversion_id IS NULL OR (u.status='active' AND u.is_purchase_enabled AND u.conversion_factor=offer.conversion_factor))
          ) AS verified
      FROM variants v JOIN supplier_products sp ON sp.variant_id=v.variant_id AND sp.business_id=${businessId}
      JOIN suppliers s ON s.id=sp.supplier_id AND s.business_id=sp.business_id AND s.status='active'
      WHERE sp.availability NOT IN ('unavailable','discontinued') AND (
        NOT EXISTS (SELECT 1 FROM supplier_service_locations l WHERE l.business_id=sp.business_id AND l.supplier_id=s.id)
        OR EXISTS (SELECT 1 FROM supplier_service_locations l WHERE l.business_id=sp.business_id AND l.supplier_id=s.id AND l.location_id=${locationId})
      )
    ), availability AS (
      SELECT variant_id,COUNT(*)::int AS active_sources,
        COUNT(*) FILTER(WHERE supplier_id<>${supplierId} AND verified)::int AS verified_backups,
        BOOL_OR(supplier_id=${supplierId}) AS focal_eligible,
        COALESCE(jsonb_agg(jsonb_build_object('supplierId',supplier_id,'name',name,'availability',availability,
          'verified',verified,'checkedOn',availability_checked_on) ORDER BY verified DESC,name)
          FILTER(WHERE supplier_id<>${supplierId}),'[]'::jsonb) AS backups
      FROM sources GROUP BY variant_id
    ), detail AS (
      SELECT v.id AS "variantId",p.name,v.sku,COALESCE(v.reorder_point>0,false) AS critical,
        COALESCE(a.active_sources,0) AS "activeSources",COALESCE(a.verified_backups,0) AS "verifiedBackups",
        COALESCE(a.focal_eligible,false) AS "focalEligible",lt.lead_time_days AS "leadTimeDays",
        COALESCE(a.backups,'[]'::jsonb) AS backups
      FROM variants x JOIN product_variants v ON v.id=x.variant_id AND v.business_id=${businessId} AND v.status='active'
      JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id AND p.status IS DISTINCT FROM 'deleted'
      LEFT JOIN availability a ON a.variant_id=v.id
      LEFT JOIN supplier_lead_times lt ON lt.business_id=v.business_id AND lt.variant_id=v.id AND lt.supplier_id=${supplierId}
    )
    SELECT *,COUNT(*) OVER()::int AS exposed,
      COUNT(*) FILTER(WHERE "activeSources"=1 AND "focalEligible") OVER()::int AS single_source,
      COUNT(*) FILTER(WHERE "verifiedBackups"=0) OVER()::int AS no_backup
    FROM detail ORDER BY critical DESC,"verifiedBackups","activeSources",name,sku LIMIT 50
  `);
  return { spend: spend!, trackedVariants: sourcing[0]?.exposed ?? 0, soleSourceVariants: sourcing[0]?.single_source ?? 0,
    unverifiedBackupVariants: sourcing[0]?.no_backup ?? 0, variants: sourcing.map(({ exposed: _exposed, single_source: _single, no_backup: _backup, ...row }) => row) };
}
