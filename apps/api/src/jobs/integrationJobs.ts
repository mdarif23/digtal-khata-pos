import { sql } from "drizzle-orm";
import { db } from "../db/schema/index.js";
import { processSyncJobs } from "../modules/integrations/integrations.service.js";

// Advance the store clock and enqueue the work in one transaction. A second
// worker can claim the next sites without issuing duplicate exports.
export async function enqueueDueStores(now = new Date()) {
  return db.execute(sql`WITH due AS (
    UPDATE integrations SET sync_after=now()+interval '5 minutes'
    WHERE id IN (SELECT id FROM integrations
      WHERE status='connected' AND platform='woocommerce' AND sync_after<=${now.toISOString()}
      AND (cardinality(hook_ids)=0 OR verified_at IS NOT NULL)
      ORDER BY sync_after,id LIMIT 20 FOR UPDATE SKIP LOCKED)
    RETURNING *
  )
  INSERT INTO integration_sync_jobs (business_id,integration_id,job_type,payload,source_key,policy_version)
    SELECT d.business_id,d.id,t.kind,'{}'::jsonb,t.kind||':store',coalesce(p.revision,0)
    FROM due d LEFT JOIN channel_policies p ON p.integration_id=d.id
    CROSS JOIN (VALUES ('order_reconcile'),('stock_push'),('price_push'),('customer_push')) AS t(kind)
    WHERE t.kind IN ('order_reconcile','stock_push')
       OR (t.kind='price_push' AND d.sync_policy->>'mappedPrices'='approved')
       OR (t.kind='customer_push' AND d.customer_sync_enabled AND d.sync_policy->>'customerProfiles'='approved'
            AND (d.customer_synced_at IS NULL OR d.customer_synced_at < now()-interval '60 minutes'))
    ON CONFLICT DO NOTHING RETURNING id`);
}

export async function runIntegrationSweeps(now = new Date()) {
  await enqueueDueStores(now);
  return processSyncJobs(new Date(), "exports");
}
