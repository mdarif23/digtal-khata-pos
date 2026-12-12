-- Read-only. Bind $1 to one authorized business ID. Investigate each exception before rollout.
WITH scope AS (SELECT $1::integer AS business_id),
layers AS (
  SELECT b.*, coalesce((SELECT sum(c.open_quantity) FROM inventory_batch_quality_cases c
    WHERE c.business_id=b.business_id AND c.batch_id=b.id),0) AS held
  FROM inventory_batches b JOIN scope USING (business_id)
), totals AS (
  SELECT variant_id, location_id, sum(quantity_remaining) AS units
  FROM layers GROUP BY variant_id, location_id
), physical AS (
  SELECT s.variant_id, s.location_id, s.quantity FROM inventory_stock s JOIN scope USING (business_id)
), differences AS (
  SELECT variant_id, location_id FROM totals FULL JOIN physical USING (variant_id,location_id)
  JOIN product_variants v ON v.id=variant_id AND v.business_id=(SELECT business_id FROM scope)
  JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
  WHERE p.tracking_type IN ('batch','serial') AND abs(coalesce(units,0)-coalesce(quantity,0))>0.00000001
), journals AS (
  SELECT j.id, count(l.entry_id)<2 OR sum(l.debit)<>sum(l.credit) AS mismatch
  FROM journal_entries j JOIN scope USING (business_id) LEFT JOIN journal_entry_lines l ON l.entry_id=j.id
  GROUP BY j.id
), disposals AS (
  SELECT e.id, coalesce(b.ledger_activated_at<=e.created_at,false) AS active,
    count(DISTINCT j.id) AS postings, round(e.quantity::numeric*e.unit_cost,2) AS expected,
    coalesce(sum(l.debit) FILTER (WHERE a.code='5070'),0) AS expense,
    coalesce(sum(l.credit) FILTER (WHERE a.code='1050'),0) AS inventory
  FROM inventory_batch_quality_events e JOIN scope USING (business_id)
  JOIN businesses b ON b.id=e.business_id
  LEFT JOIN journal_entries j ON j.business_id=e.business_id AND j.source_type='batch_disposal' AND j.source_id=e.id
  LEFT JOIN journal_entry_lines l ON l.entry_id=j.id LEFT JOIN chart_of_accounts a ON a.id=l.account_id
  WHERE e.action='dispose' GROUP BY e.id,b.ledger_activated_at
), credits AS (
  SELECT business_id,return_id,sum(amount) AS allocated FROM inventory_batch_reviews JOIN scope USING (business_id)
  WHERE kind='credit' GROUP BY business_id,return_id
)
SELECT (SELECT count(*) FROM layers) AS layers,
  (SELECT count(*) FROM differences) AS stock_mismatches,
  (SELECT count(*) FROM layers WHERE held<0 OR held>quantity_remaining+0.00000001) AS invalid_holds,
  (SELECT count(*) FROM journals) AS journals,
  (SELECT count(*) FROM journals WHERE mismatch) AS unbalanced,
  (SELECT count(*) FROM disposals) AS disposals,
  (SELECT count(*) FROM disposals WHERE NOT active) AS before_activation,
  (SELECT count(*) FROM disposals WHERE CASE WHEN active AND expected>0
    THEN postings<>1 OR expected<>expense OR expected<>inventory ELSE postings<>0 END) AS disposal_mismatches,
  (SELECT count(*) FROM credits) AS allocated_returns,
  (SELECT count(*) FROM credits c LEFT JOIN purchase_returns p ON p.business_id=c.business_id AND p.id=c.return_id
   WHERE p.id IS NULL OR c.allocated<>p.total_amount OR c.allocated<>(SELECT coalesce(sum(l.credit),0) FROM supplier_ledger l
     WHERE l.business_id=c.business_id AND l.supplier_id=p.supplier_id AND l.transaction_type='PURCHASE_RETURN'
       AND l.reference_id=c.return_id)) AS credit_mismatches;
