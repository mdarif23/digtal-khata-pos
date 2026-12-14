export async function channelHealth(client, mode) {
  const {
    rows: [checks],
  } = await client.query(
    `WITH active AS (
   SELECT i.id,i.business_id,i.platform,i.verified_at,i.hook_ids,p.checkout
   FROM integrations i LEFT JOIN channel_policies p ON p.integration_id=i.id
   WHERE i.status='connected' AND i.platform IN ('woocommerce','custom_storefront'))
 SELECT count(*)::int AS connected,
 count(*) FILTER(WHERE platform='woocommerce' AND (verified_at IS NULL OR cardinality(hook_ids)<>2 OR
   coalesce(hook_ids[1],0)<=0 OR coalesce(hook_ids[2],0)<=0 OR hook_ids[1]=hook_ids[2] OR NOT EXISTS(
   SELECT 1 FROM integration_credentials c WHERE c.integration_id=active.id AND c.business_id=active.business_id)))::int AS incomplete_woo,
 count(*) FILTER(WHERE platform='custom_storefront' AND checkout->>'returnOrigin' IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM payment_provider_configs c WHERE c.business_id=active.business_id AND c.provider='sslcommerz' AND c.enabled AND c.mode=$1))::int AS missing_merchant,
 count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM channel_reconciliation_runs r WHERE r.integration_id=active.id
   AND r.business_id=active.business_id
   AND r.business_day=((now() AT TIME ZONE 'Asia/Dhaka')-interval '2 hours')::date
   AND r.status='passed' AND r.completed_at BETWEEN r.started_at AND now()
   AND (active.platform<>'woocommerce' OR r.started_at>=active.verified_at)))::int AS missing_clean_nightly,
 (SELECT count(*)::int FROM integration_sync_jobs j JOIN active a ON a.id=j.integration_id WHERE
  (j.status='dead' AND j.updated_at>=now()-interval '24 hours') OR
  (j.status='running' AND coalesce(j.lease_until,j.updated_at+interval '5 minutes')<now()) OR (j.status='queued' AND j.next_attempt_at<now()-interval '10 minutes')) AS queue_review
 FROM active`,
    [mode],
  );
  return checks;
}
