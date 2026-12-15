-- Phase 03 support report. Run on the store after migration 0243.
-- No passwords, customer details, event bodies or pairing codes are selected.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT current_database() AS database_name, now() AS observed_at,
       mode, migrated, reason, retry_at FROM sync_delivery WHERE singleton;

SELECT business_id, location_id, generation, kind, state,
       count(*) AS records, min(seq) AS oldest_sequence,
       min(next_attempt) FILTER(WHERE state='pending') AS next_attempt,
       count(*) FILTER(WHERE state='sending' AND lease_until<=now()) AS expired_leases
FROM sync_outbox GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5;

-- The next four counts must be zero for cutover.
SELECT
 (SELECT count(*) FROM sales s WHERE s.status='completed' AND s.channel IN ('pos','offline')
   AND NOT EXISTS(SELECT FROM sync_outbox o WHERE o.kind='sale' AND o.business_id=s.business_id
     AND o.location_id=s.location_id AND o.local_id=s.id AND o.entity_id=s.sync_uuid)) AS uncovered_sales,
 (SELECT count(*) FROM customers c WHERE NOT EXISTS(SELECT FROM sync_outbox o WHERE o.kind='customer'
   AND o.business_id=c.business_id AND o.local_id=c.id AND o.entity_id=c.client_uuid)
   AND NOT EXISTS(SELECT FROM sync_id_map m WHERE m.business_id=c.business_id
     AND m.kind='customer' AND m.local_id=c.id)) AS uncovered_customers,
 (SELECT count(*) FROM sync_legacy l WHERE NOT EXISTS(SELECT FROM sync_outbox o
   WHERE o.business_id=l.business_id AND o.kind=l.kind AND o.local_id=l.local_id
     AND o.document->>'intent'='lookup')) AS unclassified_legacy,
 (SELECT count(*) FROM sync_outbox o WHERE o.state='acknowledged' AND
   (o.receipt->>'eventId' IS DISTINCT FROM o.event_id::text OR
    o.receipt->>'digest' IS DISTINCT FROM o.document->>'digest' OR
    NOT EXISTS(SELECT FROM sync_id_map m WHERE m.business_id=o.business_id AND m.local_id=o.local_id
      AND m.kind=o.kind AND m.remote_id::text=o.receipt->>'remoteId'))) AS inconsistent_receipts;

SELECT event_id, kind, local_id, seq, generation, state, attempts, dependency, last_error
FROM sync_outbox WHERE state IN ('needs_review','waiting') ORDER BY seq LIMIT 100;

SELECT event_id, local_id AS store_sale, document->>'reference' AS store_invoice,
       receipt->>'remoteId' AS cloud_sale, receipt->>'invoiceNumber' AS cloud_invoice,
       settled_at FROM sync_outbox WHERE kind='sale' AND state='acknowledged'
ORDER BY seq DESC LIMIT 100;
COMMIT;
