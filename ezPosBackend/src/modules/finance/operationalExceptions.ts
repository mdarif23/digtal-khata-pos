import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";

export const operationalExceptionViews = ["purchase_receiving", "purchase_prices", "expense_duplicates", "expense_register", "expense_documentation", "online_orders"] as const;
type View = (typeof operationalExceptionViews)[number];
export const operationalExceptionPermissions: Record<View, string> = {
  purchase_receiving: "purchases.view", expense_duplicates: "expenses.view", expense_register: "expenses.view", online_orders: "orders.view",
  purchase_prices: "purchases.view", expense_documentation: "expenses.view",
};

export async function listOperationalExceptions(businessId: number, locationIds: number[] | null, input: {
  view: View; page: number; days: number;
}) {
  if (locationIds?.length === 0) return { rows: [], hasNext: false };
  const locations = locationIds && sql.join(locationIds.map((id) => sql`${id}`), sql`, `);
  const since = new Date(Date.now() - input.days * 86_400_000).toISOString();
  const limit = 25;
  const offset = (input.page - 1) * limit;
  const result = input.view === "purchase_receiving" ? await db.execute(sql`
    SELECT d.id AS "evidenceId", p.id AS "recordId", p.purchase_order_number AS label, d.type AS issue,
      d.quantity::float8 AS quantity, d.status, d.created_at AS "recordedAt"
    FROM purchase_discrepancies d
    JOIN purchases p ON p.business_id = d.business_id AND p.id = d.purchase_id
    WHERE d.business_id = ${businessId} AND (d.status = 'open' OR d.created_at >= ${since}::timestamptz)
    ${locations ? sql`AND p.location_id IN (${locations})` : sql``}
    ORDER BY (d.status = 'open') DESC, d.id DESC LIMIT ${limit + 1} OFFSET ${offset}
  `) : input.view === "purchase_prices" ? await db.execute(sql`
    SELECT p.id AS "recordId", i.id AS "evidenceId", p.purchase_order_number AS label,
      i.unit_cost::float8 AS amount, history.median AS "recordedAmount", prod.name AS "itemName",
      'purchase_unit_price_change' AS issue, p.purchase_date AS "recordedAt"
    FROM purchases p
    JOIN pos_settings settings ON settings.business_id = p.business_id
    JOIN purchase_items i ON i.business_id = p.business_id AND i.purchase_id = p.id
    JOIN product_variants v ON v.business_id = p.business_id AND v.id = i.variant_id
    JOIN products prod ON prod.business_id = v.business_id AND prod.id = v.product_id
    CROSS JOIN LATERAL (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY sample.unit_cost)::float8 AS median, count(*) AS observations
      FROM (SELECT prior.unit_cost FROM purchase_items prior JOIN purchases ph ON ph.id = prior.purchase_id AND ph.business_id = prior.business_id
        WHERE prior.business_id = p.business_id AND prior.variant_id = i.variant_id AND prior.received_quantity > 0
          AND ph.supplier_id = p.supplier_id AND ph.location_id = p.location_id AND (ph.purchase_date, ph.id) < (p.purchase_date, p.id)
          AND ph.purchase_date >= p.purchase_date - interval '180 days'
        ORDER BY ph.purchase_date DESC, ph.id DESC, prior.id DESC LIMIT 5) sample
    ) history
    WHERE p.business_id = ${businessId} AND p.purchase_date >= ${since}::timestamptz::timestamp
      AND settings.financial_loss_policy->>'purchasePriceVariancePercent' IS NOT NULL
      AND history.observations >= 3 AND history.median > 0
      AND abs(i.unit_cost - history.median) * 100 / nullif(history.median, 0) >= (settings.financial_loss_policy->>'purchasePriceVariancePercent')::float8
      ${locations ? sql`AND p.location_id IN (${locations})` : sql``}
    ORDER BY p.purchase_date DESC, i.id DESC LIMIT ${limit + 1} OFFSET ${offset}
  `) : input.view === "expense_duplicates" ? await db.execute(sql`
    SELECT a.id AS "recordId", b.id AS "evidenceId", a.title AS label, a.amount::float8 AS amount,
      CASE WHEN nullif(lower(btrim(a.reference_no)), '') = lower(btrim(b.reference_no))
        THEN 'matching_reference' ELSE 'matching_payee_and_title' END AS issue, a.expense_date AS "recordedAt"
    FROM expenses a
    JOIN expenses b ON b.business_id = a.business_id AND b.id < a.id AND b.deleted_at IS NULL AND b.amount = a.amount
      AND b.expense_date BETWEEN a.expense_date - 7 AND a.expense_date + 7
    WHERE a.business_id = ${businessId} AND a.deleted_at IS NULL AND a.expense_date >= ${since}::timestamptz::date
      ${locations ? sql`AND a.location_id IN (${locations}) AND b.location_id IN (${locations})` : sql``}
      AND (nullif(lower(btrim(a.reference_no)), '') = lower(btrim(b.reference_no))
        OR (a.expense_date = b.expense_date AND a.category_id IS NOT DISTINCT FROM b.category_id
          AND nullif(lower(btrim(a.payee)), '') = lower(btrim(b.payee))
          AND lower(btrim(a.title)) = lower(btrim(b.title))))
    ORDER BY a.expense_date DESC, a.id DESC, b.id DESC LIMIT ${limit + 1} OFFSET ${offset}
  `) : input.view === "expense_register" ? await db.execute(sql`
    SELECT e.id AS "recordId", p.id AS "evidenceId", e.title AS label, p.amount::float8 AS amount,
      coalesce(m.amount, 0)::float8 AS "recordedAmount", 'drawer_amount_difference' AS issue, p.created_at AS "recordedAt"
    FROM expenses e
    JOIN expense_payments p ON p.business_id = e.business_id AND p.expense_id = e.id
    LEFT JOIN LATERAL (
      SELECT sum(t.amount) AS amount FROM register_transactions t
      WHERE t.business_id = p.business_id AND t.session_id = p.register_session_id
        AND t.reference_type = 'expense_payment' AND t.reference_id = p.id AND t.type = 'cash_out'
    ) m ON true
    WHERE e.business_id = ${businessId} AND e.deleted_at IS NULL AND p.register_session_id IS NOT NULL
      AND p.created_at >= ${since}::timestamptz AND abs(p.amount - coalesce(m.amount, 0)) >= 0.01
      ${locations ? sql`AND e.location_id IN (${locations})` : sql``}
    ORDER BY p.id DESC LIMIT ${limit + 1} OFFSET ${offset}
  `) : input.view === "expense_documentation" ? await db.execute(sql`
    SELECT e.id AS "recordId", e.id AS "evidenceId", e.title AS label, e.amount::float8 AS amount,
      'settled_expense_missing_document' AS issue, e.expense_date AS "recordedAt"
    FROM expenses e JOIN pos_settings settings ON settings.business_id = e.business_id
    WHERE e.business_id = ${businessId} AND e.deleted_at IS NULL AND e.paid_amount > 0
      AND e.expense_date >= ${since}::timestamptz::date
      AND e.amount >= (settings.financial_loss_policy->>'expenseDocumentationAmount')::numeric
      AND NOT EXISTS (SELECT 1 FROM expense_attachments a WHERE a.business_id = e.business_id AND a.expense_id = e.id AND a.deleted_at IS NULL)
      ${locations ? sql`AND e.location_id IN (${locations})` : sql``}
    ORDER BY e.expense_date DESC, e.id DESC LIMIT ${limit + 1} OFFSET ${offset}
  `) : await db.execute(sql`
    SELECT s.id AS "recordId", h.id AS "evidenceId", s.invoice_number AS label, finding.issue,
      h.courier_cod_amount::float8 AS "expectedCollection", s.due_amount::float8 AS "recordedDue",
      s.fulfillment_status AS status, coalesce(h.updated_at, s.purchase_date AT TIME ZONE 'UTC') AS "recordedAt"
    FROM sales s
    LEFT JOIN sale_shipments h ON h.business_id = s.business_id AND h.sale_id = s.id
    CROSS JOIN LATERAL (VALUES
      (CASE WHEN h.status = 'delivered' AND h.courier_cod_amount > 0 AND s.due_amount > 0 THEN 'delivered_cod_balance' END),
      (CASE WHEN h.status = 'failed' THEN 'failed_delivery' END),
      (CASE WHEN h.courier_provider = 'steadfast' AND h.courier_return_status IN ('partial_delivered_return_received','cancelled_return_received')
        AND NOT EXISTS (SELECT 1 FROM audit_log evidence WHERE evidence.business_id = s.business_id AND evidence.entity_id = s.id
          AND evidence.entity_type = 'sale' AND evidence.action = 'order.steadfast_return_recorded'
          AND evidence.metadata->>'consignmentId' = h.courier_consignment_id) THEN 'courier_return_uninspected' END),
      (CASE WHEN s.payment_status = 'paid' AND s.final_total > 0
        AND s.fulfillment_status IN ('unfulfilled','confirmed','processing','packed','ready_to_ship','ready_for_pickup')
        AND s.purchase_date < (now() AT TIME ZONE 'UTC') - interval '7 days' THEN 'paid_awaiting_fulfillment' END)
    ) finding(issue)
    WHERE s.business_id = ${businessId} AND s.channel IN ('custom_storefront','woocommerce')
      AND (s.status = 'completed' OR finding.issue = 'courier_return_uninspected')
      AND finding.issue IS NOT NULL
      AND (finding.issue IN ('delivered_cod_balance', 'courier_return_uninspected')
        OR coalesce(h.updated_at, s.purchase_date AT TIME ZONE 'UTC') >= ${since}::timestamptz)
      ${locations ? sql`AND s.location_id IN (${locations})` : sql``}
    ORDER BY "recordedAt" DESC, s.id DESC, finding.issue LIMIT ${limit + 1} OFFSET ${offset}
  `);
  return { rows: result.rows.slice(0, limit), hasNext: result.rows.length > limit };
}
