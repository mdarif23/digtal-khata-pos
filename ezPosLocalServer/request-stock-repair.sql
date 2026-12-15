-- Store database only. Run with psql -v expected_generation=N -v expected_revision=N
-- after the documented offline register, backup and receipt checks.
\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(244,1);
UPDATE store_revision r SET repair=true FROM store_runtime s
WHERE s.profile='store' AND s.business_id=r.business_id AND s.location_id=r.location_id
  AND s.generation=r.generation AND r.generation=:'expected_generation'::integer
  AND r.revision=:'expected_revision'::bigint AND r.stream='stock-catalog-v1'
  AND NOT EXISTS(SELECT FROM sync_outbox WHERE state<>'acknowledged')
  AND NOT EXISTS(SELECT FROM sales WHERE status='completed' AND channel IN ('pos','offline') AND synced_at IS NULL)
  AND NOT EXISTS(SELECT FROM stock_effects WHERE revision IS NULL)
  AND NOT EXISTS(SELECT FROM offline_allocations WHERE status='active' AND allocated_qty>consumed_qty)
RETURNING r.business_id,r.location_id,r.generation,r.revision,r.repair;
\if :ROW_COUNT
  COMMIT;
  \echo 'Stock verification requested. Keep checkout stopped until the new revision is verified.'
\else
  ROLLBACK;
  \echo 'Request refused. Check the scope, current revision, offline stock and pending receipts.'
  \quit
\endif
