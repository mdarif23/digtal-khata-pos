import type { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { recordAuditInTx } from "../../services/audit.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";

// Never replay a financial write, a previous connection's work, an obsolete
// export policy or an older failure superseded by another job for the source.
const replayable = sql`j.status='dead' AND j.source_key IS NOT NULL AND i.platform='woocommerce'
  AND j.created_at>=i.verified_at AND j.job_type IN ('stock_push','price_push','order_reconcile','order_webhook_retry')
  AND (j.job_type IN ('order_reconcile','order_webhook_retry') OR j.policy_version=coalesce(p.revision,0))
  AND NOT EXISTS(SELECT 1 FROM integration_sync_jobs other WHERE other.integration_id=j.integration_id
    AND other.source_key=j.source_key AND (other.id>j.id OR other.status IN ('queued','running')))`;
export async function syncQueue(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const business = getBusinessId(req),
    site = Number(req.params.integrationId),
    job = Number(req.params.jobId);
  if (
    !Number.isSafeInteger(site) ||
    site <= 0 ||
    (req.method === "POST" && (!Number.isSafeInteger(job) || job <= 0))
  )
    return res.status(400).json({ success: false, message: "Select a valid store and task." });
  try {
    const data = await db.transaction(async (tx) => {
      const linked = await tx.execute(
        sql`SELECT id FROM integrations WHERE id=${site} AND business_id=${business} AND status='connected' FOR SHARE`,
      );
      if (!linked.rowCount) throw new NotFoundError("Choose a connected store.");
      if (req.method === "POST") {
        const queued =
          await tx.execute(sql`UPDATE integration_sync_jobs j SET status='queued',attempts=0,
       lease_id=NULL,lease_until=NULL,"lastError"=NULL,next_attempt_at=now(),updated_at=now()
       FROM integrations i LEFT JOIN channel_policies p ON p.integration_id=i.id
       WHERE i.id=j.integration_id AND i.id=${site} AND i.business_id=${business} AND j.business_id=${business}
       AND j.id=${job} AND ${replayable} RETURNING j.id`);
        if (!queued.rowCount) throw new ConflictError("Refresh activity. This task cannot be retried.");
        await recordAuditInTx(tx, {
          businessId: business,
          actorUserId: req.user!.id,
          action: "integration.retry",
          entityType: "integration",
          entityId: site,
          metadata: { job },
        });
        return { queued: true };
      }
      const {
        rows: [counts],
      } = await tx.execute(sql`SELECT
     count(*) FILTER(WHERE status='queued')::int queued,count(*) FILTER(WHERE status='running')::int running,
     count(*) FILTER(WHERE status='succeeded')::int completed,count(*) FILTER(WHERE status='dead')::int failed,
     count(*) FILTER(WHERE (status='queued' AND next_attempt_at<now()-interval '10 minutes') OR
       (status='running' AND coalesce(lease_until,updated_at+interval '5 minutes')<now()))::int delayed
     FROM integration_sync_jobs WHERE business_id=${business} AND integration_id=${site}
     AND (status IN ('queued','running') OR updated_at>=now()-interval '24 hours')`);
      const jobs =
        await tx.execute(sql`SELECT j.id,j.job_type AS kind,j.status,j.attempts,j.updated_at AS "updatedAt",
     j.next_attempt_at AS "nextAttemptAt",coalesce((${replayable}),false) AS retryable
     FROM integration_sync_jobs j JOIN integrations i ON j.integration_id=i.id LEFT JOIN channel_policies p ON p.integration_id=i.id
     WHERE j.integration_id=${site} AND j.business_id=${business}
     AND (j.status IN ('running','queued') OR (j.status='dead' AND j.updated_at>=now()-interval '24 hours'))
     ORDER BY (j.status='dead') DESC,j.updated_at DESC LIMIT 25`);
      const reviews = await tx.execute(sql`SELECT products.id,products.name FROM channel_publications cp
     JOIN products ON products.id=cp.product_id AND products.business_id=${business}
     LEFT JOIN channel_policies p ON p.integration_id=cp.integration_id
     WHERE cp.integration_id=${site} AND cp.stage='review' AND (p.product_ids IS NULL OR products.id=ANY(p.product_ids))
     ORDER BY cp.changed_at DESC LIMIT 20`);
      return { counts, jobs: jobs.rows, reviews: reviews.rows, checkedAt: new Date().toISOString() };
    });
    return res.json({ success: true, data });
  } catch (e) {
    sendSafeError(res, e, "Unable to check the sync queue. Refresh activity.");
  }
}
