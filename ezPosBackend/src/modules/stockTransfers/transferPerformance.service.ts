import { eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { BadRequestError } from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";

type ReportScope = { businessId: number; userId: number; owner: boolean; expenses: boolean; valuation: boolean };
type PerformanceRow = {
  sourceId: number | null; destinationId: number | null;
  source: string | null; destination: string | null; total: number; completed: number; cancelled: number;
  shipped: number; received: number; partialReceipts: number; receivingTransfers: number; discrepant: number; dispatched: number;
  lost: number; returned: number; onTime: number; datedDeliveries: number; scheduled: number; scheduledCompleted: number;
  approvalHours: number | null; pickHours: number | null; dispatchHours: number | null;
  transportHours: number | null; receivingHours: number | null;
  costedTransfers: number; costedUnits: number; booked: string | null; paid: string | null; shippedValue: string | null; lostValue: string | null;
};

export async function readTransferPerformance(scope: ReportScope, from: string, to: string) {
  if (from > to || (Date.parse(to) - Date.parse(from)) / 86_400_000 >= 366) {
    throw new BadRequestError("Select a reporting period of up to 366 days.");
  }
  const { businessId } = scope;
  const [[business], assigned] = await Promise.all([
    db.select({ timezone: businesses.timezone, currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId)),
    scope.owner ? Promise.resolve([]) : listAccessibleLocationIds(businessId, scope.userId, false)]);
  const { timezone = "UTC", currency = "BDT" } = business ?? {};
  const { rows } = await db.execute<PerformanceRow>(sql`
    WITH cohort AS MATERIALIZED (
      SELECT t.*, src.name AS source, dst.name AS destination
      FROM stock_transfers t
      JOIN locations src ON (src.business_id, src.id) = (t.business_id, t.from_location_id)
      JOIN locations dst ON (dst.business_id, dst.id) = (t.business_id, t.to_location_id)
      WHERE t.business_id = ${businessId}
        AND t.created_at >= (${from}::date::timestamp AT TIME ZONE ${timezone})
        AND t.created_at < ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone})
        ${scope.owner ? sql`` : sql`AND t.from_location_id = ANY(${sql.param(assigned)}::int[])
          AND t.to_location_id = ANY(${sql.param(assigned)}::int[])`}
    ), lines AS (
      SELECT i.transfer_id, SUM(i.quantity_shipped) AS shipped, SUM(i.quantity_received) AS received
      FROM cohort t JOIN stock_transfer_items i ON (i.business_id, i.transfer_id) = (t.business_id, t.id)
      GROUP BY i.transfer_id
    ), actions AS (
      SELECT t.id,
        MIN(a.created_at) FILTER (WHERE a.action IN ('stock_transfer.authorized','stock_transfer.auto_reserved')) AS approved,
        MIN(a.created_at) FILTER (WHERE a.action = 'stock_transfer.picked') AS picked,
        BOOL_OR(a.action = 'stock_transfer.automated_draft') AS scheduled
      FROM cohort t JOIN audit_log a ON (a.business_id,a.entity_id) = (t.business_id,t.id)
        AND a.entity_type = 'stock_transfer'
        AND a.action IN ('stock_transfer.authorized','stock_transfer.auto_reserved','stock_transfer.picked','stock_transfer.automated_draft')
      GROUP BY t.id
    ), receipt_facts AS (
      SELECT t.id AS transfer_id, COUNT(DISTINCT r.id)::int AS count, MIN(r.received_at) AS first_receipt,
        COALESCE(SUM((j.line->>'returned')::numeric),0) AS returned
      FROM cohort t JOIN stock_transfer_receipts r ON (r.business_id,r.transfer_id) = (t.business_id,t.id)
      CROSS JOIN LATERAL jsonb_array_elements(r.lines) j(line)
      GROUP BY t.id
    ), accepted AS (
      SELECT t.id AS transfer_id, (j.line->>'shipmentId')::int AS shipment_id,
        SUM((j.line->>'received')::numeric) AS accepted,
        MAX(r.received_at) FILTER (WHERE (j.line->>'received')::numeric > 0) AS last_receipt
      FROM cohort t JOIN stock_transfer_receipts r ON (r.business_id,r.transfer_id) = (t.business_id,t.id)
      CROSS JOIN LATERAL jsonb_array_elements(r.lines) j(line)
      WHERE j.line ? 'shipmentId'
      GROUP BY t.id, (j.line->>'shipmentId')::int
    ), shipment_facts AS (
      SELECT sh.transfer_id, sh.id, sh.shipped_at, sh.expected_date, MAX(a.last_receipt) AS last_receipt,
        MAX(a.accepted) >= SUM(i.quantity) AS delivered
      FROM cohort t JOIN stock_transfer_shipments sh ON (sh.business_id,sh.transfer_id) = (t.business_id,t.id)
      JOIN stock_transfer_shipment_items i ON (i.business_id,i.transfer_id,i.shipment_id) = (sh.business_id,sh.transfer_id,sh.id)
      LEFT JOIN accepted a ON (a.transfer_id,a.shipment_id) = (sh.transfer_id,sh.id)
      GROUP BY sh.transfer_id,sh.id
    ), delivery AS (
      SELECT transfer_id,
        COUNT(*) FILTER (WHERE delivered AND expected_date IS NOT NULL)::int AS dated,
        COUNT(*) FILTER (WHERE delivered AND (last_receipt AT TIME ZONE ${timezone})::date <= expected_date)::int AS on_time,
        SUM(EXTRACT(EPOCH FROM last_receipt-shipped_at)/3600) FILTER (WHERE delivered) AS transport,
        COUNT(*) FILTER (WHERE delivered)::int AS delivered
      FROM shipment_facts GROUP BY transfer_id
    ), exceptions AS (
      SELECT t.id,
        COALESCE(SUM(e.quantity) FILTER (WHERE e.resolution_kind='written_off'),0) AS lost
      FROM cohort t JOIN stock_transfer_exceptions e ON (e.business_id,e.transfer_id) = (t.business_id,t.id)
      GROUP BY t.id
    ), discrepancies AS (
      SELECT DISTINCT t.id FROM cohort t JOIN transfer_discrepancies d ON (d.business_id,d.transfer_id) = (t.business_id,t.id)
    )${scope.expenses ? sql`, costs AS (
      SELECT t.id, COUNT(*)::int AS count, SUM(e.amount) AS booked, SUM(e.paid_amount) AS paid
      FROM cohort t JOIN expenses e ON (e.business_id,e.stock_transfer_id) = (t.business_id,t.id)
      WHERE e.deleted_at IS NULL GROUP BY t.id
    )` : sql``}${scope.valuation ? sql`, values_moved AS (
      SELECT t.id, SUM((j.lot->>'quantity')::numeric *
        ((j.lot->>'purchasePrice')::numeric + COALESCE((j.lot->>'additionalCostPerUnit')::numeric,0))) AS value
      FROM cohort t JOIN stock_transfer_shipment_items i ON (i.business_id,i.transfer_id) = (t.business_id,t.id)
      CROSS JOIN LATERAL jsonb_array_elements(i.lots) j(lot) GROUP BY t.id
    ), values_lost AS (
      SELECT t.id, SUM((j.lot->>'quantity')::numeric *
        ((j.lot->>'purchasePrice')::numeric + COALESCE((j.lot->>'additionalCostPerUnit')::numeric,0))) AS value
      FROM cohort t JOIN stock_transfer_exceptions e ON (e.business_id,e.transfer_id) = (t.business_id,t.id)
        AND e.resolution_kind='written_off'
      CROSS JOIN LATERAL jsonb_array_elements(e.lots) j(lot) GROUP BY t.id
    )` : sql``}
    SELECT t.from_location_id AS "sourceId", t.to_location_id AS "destinationId",
      t.source, t.destination, COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE t.status='received')::int AS completed,
      COUNT(*) FILTER (WHERE t.status='cancelled')::int AS cancelled,
      COUNT(*) FILTER (WHERE l.shipped>0)::int AS dispatched,
      COALESCE(SUM(l.shipped),0)::float8 AS shipped, COALESCE(SUM(l.received),0)::float8 AS received,
      COUNT(*) FILTER (WHERE r.count>1 OR (r.count>0 AND t.status='partially_received'))::int AS "partialReceipts",
      COUNT(*) FILTER (WHERE r.count>0)::int AS "receivingTransfers",
      COUNT(*) FILTER (WHERE d.id IS NOT NULL OR e.id IS NOT NULL)::int AS discrepant,
      COALESCE(SUM(e.lost),0)::float8 AS lost, COALESCE(SUM(r.returned),0)::float8 AS returned,
      COALESCE(SUM(v.on_time),0)::int AS "onTime", COALESCE(SUM(v.dated),0)::int AS "datedDeliveries",
      COUNT(*) FILTER (WHERE a.scheduled)::int AS scheduled,
      COUNT(*) FILTER (WHERE a.scheduled AND t.status='received')::int AS "scheduledCompleted",
      AVG(EXTRACT(EPOCH FROM COALESCE(a.approved,t.authorized_at)-t.created_at)/3600)::float8 AS "approvalHours",
      AVG(EXTRACT(EPOCH FROM a.picked-COALESCE(a.approved,t.authorized_at))/3600)::float8 AS "pickHours",
      AVG(EXTRACT(EPOCH FROM t.shipped_at-COALESCE(a.picked,a.approved,t.authorized_at))/3600)::float8 AS "dispatchHours",
      (SUM(v.transport) / NULLIF(SUM(v.delivered),0))::float8 AS "transportHours",
      AVG(EXTRACT(EPOCH FROM t.received_at-r.first_receipt)/3600)::float8 AS "receivingHours",
      ${scope.expenses ? sql`COUNT(c.id)::int AS "costedTransfers",
        COALESCE(SUM(l.shipped) FILTER (WHERE c.id IS NOT NULL),0)::float8 AS "costedUnits",
        COALESCE(SUM(c.booked),0)::text AS booked, COALESCE(SUM(c.paid),0)::text AS paid`
        : sql`0 AS "costedTransfers", 0 AS "costedUnits", null::text AS booked, null::text AS paid`},
      ${scope.valuation ? sql`SUM(m.value)::text AS "shippedValue", SUM(w.value)::text AS "lostValue"`
        : sql`null::text AS "shippedValue", null::text AS "lostValue"`}
    FROM cohort t LEFT JOIN lines l ON l.transfer_id=t.id LEFT JOIN actions a ON a.id=t.id
    LEFT JOIN receipt_facts r ON r.transfer_id=t.id LEFT JOIN delivery v ON v.transfer_id=t.id
    LEFT JOIN exceptions e ON e.id=t.id LEFT JOIN discrepancies d ON d.id=t.id
    ${scope.expenses ? sql`LEFT JOIN costs c ON c.id=t.id` : sql``}
    ${scope.valuation ? sql`LEFT JOIN values_moved m ON m.id=t.id LEFT JOIN values_lost w ON w.id=t.id` : sql``}
    GROUP BY GROUPING SETS ((), (t.from_location_id,t.to_location_id,t.source,t.destination))
    ORDER BY GROUPING(t.source) DESC, COUNT(*) DESC, t.source, t.destination, t.from_location_id, t.to_location_id
  `);
  const [summary, ...routes] = rows;
  return { from, to, timezone, currency, summary, routes, canViewCosts: scope.valuation, canViewExpenses: scope.expenses };
}
