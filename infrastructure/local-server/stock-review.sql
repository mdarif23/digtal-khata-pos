-- Run locally after 0244. No customer details, passwords or receipt contents.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT profile,business_id,location_id,generation,recovery,verified_at,valid_until FROM store_runtime;
SELECT business_id,location_id,generation,stream,revision,repair FROM store_revision
ORDER BY business_id,location_id,generation;
SELECT business_id,location_id,generation,manifest->>'revision' AS downloading,
       jsonb_array_length(manifest->'hashes') AS expected_pages,
       (SELECT count(*) FROM stock_pages p WHERE p.business_id=t.business_id AND p.location_id=t.location_id
         AND p.revision=(t.manifest->>'revision')::bigint) AS received_pages
FROM stock_stage t;
SELECT business_id,location_id,generation,state,count(*) FROM sync_outbox
WHERE state<>'acknowledged' GROUP BY 1,2,3,4;
SELECT business_id,location_id,variant_id,count(*) AS unmatched,sum(delta) AS pending_delta
FROM stock_effects WHERE revision IS NULL GROUP BY 1,2,3 ORDER BY 1,2,3;
SELECT b.business_id,b.location_id,b.variant_id,b.physical,b.assigned,b.pending,b.available_before_holds,
       g.remaining AS unspent_grant,s.quantity AS local_stock,browser_held_quantity(s.id) AS browser_holds
FROM store_stock_position b
LEFT JOIN store_budget g USING(business_id,location_id,variant_id)
LEFT JOIN inventory_stock s USING(business_id,location_id,variant_id)
WHERE b.pending<>0 OR g.remaining IS NULL OR s.id IS NULL
  OR abs(g.remaining-b.available_before_holds)>1e-8 OR abs(s.quantity-b.available_before_holds)>1e-8
  OR browser_held_quantity(s.id)>b.available_before_holds+1e-8
ORDER BY 1,2,3;
SELECT business_id,location_id,terminal_id,variant_id,allocated_qty-consumed_qty AS outstanding,
       expires_at,expires_at<=now() AS expired_for_checkout
FROM offline_allocations WHERE status='active' AND allocated_qty>consumed_qty ORDER BY 1,2,3,4;
COMMIT;
