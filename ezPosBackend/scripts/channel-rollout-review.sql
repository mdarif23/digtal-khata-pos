-- Read-only snapshot after 0233. Also run integration-safety-review.sql.
-- Retain inside the incident record. IDs are internal. No credentials or buyer data.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='30s';
SELECT i.business_id, i.id AS site_id, i.platform, i.status, i.location_id,
  l.status AS branch_state, b.mode, i.last_sync_at, i.sync_after, i.order_cursor,
  CASE WHEN i.platform <> 'woocommerce' THEN 'api'
       WHEN cardinality(i.hook_ids)=0 THEN 'legacy or disconnected'
       WHEN i.verified_at IS NULL THEN 'awaiting signed callback'
       ELSE 'verified' END AS delivery,
  (SELECT array_agg(m.user_id ORDER BY m.user_id) FROM business_memberships m
    JOIN roles r ON r.id=m.role_id WHERE m.business_id=i.business_id
    AND r.slug='owner' AND m.status='active') AS reviewers,
  (SELECT count(*) FROM integrations peer WHERE peer.business_id=i.business_id
    AND peer.store_url=i.store_url AND peer.status<>'disconnected') AS matching_active_urls,
  p.revision,p.price_mode,p.currency,p.buffer,cardinality(p.product_ids) AS selected_products,
  (SELECT count(*) FROM integration_product_mappings m WHERE m.integration_id=i.id) AS mapped,
  (SELECT count(*) FROM channel_publications q WHERE q.integration_id=i.id AND q.stage<>'linked') AS unfinished,
  (SELECT count(*) FROM channel_remote_orders r WHERE r.integration_id=i.id AND r.status<>'linked') AS unsettled,
  (SELECT count(*) FROM sales s WHERE s.integration_id=i.id AND s.status='pending') AS pending_sales,
  (SELECT count(*) FROM sales s WHERE s.integration_id=i.id AND s.channel='woocommerce' AND NOT EXISTS
    (SELECT 1 FROM integration_order_mappings m WHERE m.integration_id=i.id AND m.sale_id=s.id)) AS sales_missing_link,
  (SELECT count(*) FROM integration_sync_jobs j WHERE j.integration_id=i.id AND j.status IN ('queued','running','dead')) AS outstanding_jobs
FROM integrations i JOIN businesses b ON b.id=i.business_id
LEFT JOIN locations l ON l.id=i.location_id AND l.business_id=i.business_id
LEFT JOIN channel_policies p ON p.integration_id=i.id AND p.business_id=i.business_id
ORDER BY i.business_id,i.id;

SELECT business_id,id AS key_id,integration_id,scopes,environment,sandbox_only,
  suspended_at,expires_at,last_used_at,request_count,
  (integration_id IS NULL AND NOT sandbox_only) AS shared_order_boundary
FROM storefront_api_keys WHERE revoked_at IS NULL ORDER BY business_id,id;

SELECT business_id, integration_id,job_type,status,count(*) AS jobs,
  min(next_attempt_at) AS oldest_due,
  count(*) FILTER (WHERE status='running' AND (lease_until IS NULL OR lease_until<now())) AS lost_leases
FROM integration_sync_jobs WHERE status IN ('queued','running','dead')
GROUP BY business_id,integration_id,job_type,status ORDER BY 1,2,3,4;

SELECT d.business_id,d.endpoint_id,e.integration_id,d.status,count(*) AS deliveries,
  min(d.created_at) AS oldest, max(d.replay_count) AS max_replays
FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id
WHERE d.status<>'delivered' GROUP BY 1,2,3,4 ORDER BY 1,2,3,4;

-- Compare sale-reservation counts to stock. Excess reserved units may also
-- be offline allocations. Never auto-correct these rows.
SELECT s.business_id,s.location_id,s.variant_id,s.quantity,s.reserved_quantity,
 coalesce(sum(r.quantity),0) AS active_holds
FROM inventory_stock s LEFT JOIN inventory_reservations r
  ON r.stock_id=s.id AND r.business_id=s.business_id AND r.status='active'
GROUP BY s.id HAVING s.reserved_quantity > s.quantity OR coalesce(sum(r.quantity),0)>s.reserved_quantity
ORDER BY s.business_id,s.location_id,s.variant_id;
ROLLBACK;
