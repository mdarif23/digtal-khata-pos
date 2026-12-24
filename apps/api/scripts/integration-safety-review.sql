-- Operator report, compatible before and after migration 0230.
-- Run on a restricted connection. Keep internal IDs in the incident record.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';

-- One row per affected business. Never print keys, URLs or buyer contact data.
WITH exposed AS (
  SELECT business_id FROM integrations UNION SELECT business_id FROM storefront_api_keys
  UNION SELECT business_id FROM webhook_endpoints UNION SELECT business_id FROM storefronts
)
SELECT b.id AS business_id, b.mode, b.status,
  (SELECT array_agg(m.user_id ORDER BY m.user_id) FROM business_memberships m
   JOIN roles r ON r.id=m.role_id
   WHERE m.business_id=b.id AND r.slug='owner' AND m.status='active') AS owner_user_ids,
  (SELECT count(*) FROM storefront_api_keys k WHERE k.business_id=b.id
    AND k.revoked_at IS NULL AND k.environment='test') AS legacy_test_keys,
  (SELECT count(*) FROM storefront_api_keys k WHERE k.business_id=b.id
    AND k.revoked_at IS NULL) AS active_keys,
  (SELECT count(*) FROM storefronts s WHERE s.business_id=b.id
    AND s.archived_at IS NULL AND s.status='draft') AS drafts,
  (SELECT count(*) FROM webhook_endpoints e WHERE e.business_id=b.id
    AND e.status='active') AS active_endpoints
FROM exposed x JOIN businesses b ON b.id=x.business_id ORDER BY b.id;

-- A recent legacy timestamp is not proof of a successful stock push.
SELECT i.business_id, i.id AS connection_id, i.status, i.location_id, i.last_sync_at,
  i.customer_sync_enabled, i.customer_synced_at,
  coalesce(i.sync_policy->>'customerProfiles'='approved',false) AS approval_marker,
  (SELECT min(j.next_attempt_at) FROM integration_sync_jobs j WHERE j.integration_id=i.id
    AND j.status IN ('queued','running')) AS oldest_work_due,
  (SELECT count(*) FROM integration_sync_logs l WHERE l.integration_id=i.id
    AND l.status='error' AND l.created_at >= now()-interval '7 days') AS recent_errors
FROM integrations i ORDER BY i.business_id, i.id;

SELECT j.business_id, j.integration_id, j.id AS job_id, j.job_type, j.status, j.attempts
FROM integration_sync_jobs j JOIN integrations i ON j.integration_id=i.id
WHERE j.status IN ('dead','cancelled') OR (j.status IN ('queued','running')
  AND (i.status <> 'connected' OR j.job_type='product_push' OR j.next_attempt_at < now()-interval '1 hour'))
ORDER BY j.business_id, j.id;

-- Check against Woo product and variation IDs before considering a repair.
SELECT m.business_id, m.integration_id, m.ez_product_id, v.id AS unlinked_variant
FROM integration_product_mappings m
JOIN product_variants v ON v.product_id=m.ez_product_id AND v.business_id=m.business_id
LEFT JOIN integration_variant_mappings x ON x.integration_id=m.integration_id AND x.ez_variant_id=v.id
WHERE v.status='active' AND x.id IS NULL ORDER BY m.business_id, m.integration_id, v.id;

-- Status-only Woo captures are candidates for investigation, never automatic reversals.
-- Compare the reference to actual gateway or courier collection evidence.
SELECT s.business_id, s.integration_id, s.id AS sale_id, s.external_order_id,
  s.payment_status, s.final_total, s.due_amount, p.id AS payment_id, p.amount
FROM sales s JOIN sale_payments p ON p.sale_id=s.id AND p.business_id=s.business_id
WHERE s.channel='woocommerce' AND p.payment_method='woocommerce'
ORDER BY s.business_id,s.id;

-- Missing local links and duplicate remote identities. Remote-only absences
-- require a separate comparison to the merchant's Woo order export.
SELECT s.business_id, s.integration_id, s.external_order_id, count(*) AS sales,
  count(m.id) AS matching_links
FROM sales s LEFT JOIN integration_order_mappings m ON m.sale_id=s.id
  AND m.integration_id=s.integration_id AND m.external_order_id=s.external_order_id
WHERE s.channel='woocommerce'
GROUP BY s.business_id, s.integration_id, s.external_order_id
HAVING count(*) <> 1 OR count(m.id) <> 1;
ROLLBACK;
