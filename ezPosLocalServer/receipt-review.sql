-- psql -X -v ON_ERROR_STOP=1 -v business_id=... -v location_id=... -v day=YYYY-MM-DD -f receipt-review.sql
-- Run separately against the LAN and the cloud. Includes store-originated
-- receipts only. An absent row is a discrepancy even if aggregate totals agree.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH issued AS (
  SELECT r.*,s.status,s.due_amount,
    coalesce((SELECT sum((p->>'amount')::numeric)
      FROM jsonb_array_elements(r.facts->'payments') p),0) AS paid
  FROM receipt_status r JOIN sales s ON s.business_id=r.business_id AND s.id=r.sale_id
  WHERE r.business_id=:'business_id'::integer AND r.location_id=:'location_id'::integer
    AND r.business_day=:'day'::date AND r.origin_generation IS NOT NULL
)
SELECT business_day,origin_generation,counter_id,register_id,shift_id,cashier_id,
       origin_uuid,provisional,store_invoice,confirmed_invoice,delivery_state,currency,
       (facts->>'total')::numeric AS gross,paid,(facts->>'change')::numeric AS change,
       (facts->>'due')::numeric AS original_due,(facts->>'vat')::numeric AS tax,
       (facts->>'total')::numeric-paid-(facts->>'due')::numeric AS difference,
       status,due_amount AS outstanding,policy_revision,digest
FROM issued ORDER BY origin_uuid;
COMMIT;
