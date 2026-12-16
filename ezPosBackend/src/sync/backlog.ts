import type { PoolClient } from "pg";

// One snapshot, independent of pagination, leases, customer dependencies and
// retry limits. A missing sale marker and its outstanding event count once.
export async function backlog(c: Pick<PoolClient, "query">, business: number, location: number) {
  const { rows: [row] } = await c.query(`
    WITH events AS (
      SELECT kind,local_id,state,document->>'recordedAt' AS recorded_at,
        last_error LIKE 'Verification pending.%' AS verifying,next_attempt>now() AS delayed FROM sync_outbox
      WHERE business_id=$1 AND location_id=$2 AND state<>'acknowledged'
    ), receipts AS (
      SELECT local_id AS id FROM events WHERE kind='sale'
      UNION
      SELECT id FROM sales WHERE business_id=$1 AND location_id=$2
        AND channel IN ('pos','offline') AND status='completed' AND synced_at IS NULL
    )
    SELECT count(*)::int AS pending, min(id) AS oldest,
      (SELECT min(recorded_at) FROM events) AS recorded,
      (SELECT min(purchase_date AT TIME ZONE 'UTC') FROM sales WHERE business_id=$1 AND location_id=$2
        AND channel IN ('pos','offline') AND status='completed' AND synced_at IS NULL) AS purchased,
      EXISTS(SELECT FROM events WHERE verifying) AS verifying,
      EXISTS(SELECT FROM events WHERE delayed) AS delayed,
      (SELECT count(*)::int FROM events WHERE kind='customer') AS customers,
      (SELECT count(*)::int FROM events WHERE state='waiting') AS waiting,
      (SELECT count(*)::int FROM events WHERE state='needs_review') AS review,
      (SELECT coalesce(max(seq),0)::text FROM sync_outbox WHERE business_id=$1 AND location_id=$2) AS seq,
      EXISTS(SELECT FROM sales WHERE business_id=$1 AND location_id IS DISTINCT FROM $2
        AND channel IN ('pos','offline') AND status='completed' AND synced_at IS NULL) AS misplaced,
      EXISTS(SELECT FROM store_delivery d JOIN store_work w USING(id)
        WHERE w.business_id=$1 AND w.location_id=$2 AND d.confirmed_at IS NULL AND w.kind IN ('damage','count'))
      OR EXISTS(SELECT FROM cash_delivery d JOIN cash_outcomes o USING(origin) JOIN cash_holds h USING(origin)
        WHERE h.business_id=$1 AND h.location_id=$2 AND d.confirmed_at IS NULL AND o.void_sale IS NOT NULL)
        AS adjustments
    FROM receipts`, [business, location]);
  const oldestTime=Math.min(...[row.recorded,row.purchased].filter(Boolean)
    .map(date=>new Date(date).getTime()).filter(Number.isFinite));
  const outstanding = Number(row.pending) + Number(row.customers);
  return {
    oldestAgeSeconds:Number.isFinite(oldestTime) ? Math.max(0,Math.floor((Date.now()-oldestTime)/1000)) : null,
    queueReason:row.review ? "Manager review required." : row.verifying ? "Verifying previous uploads with the cloud."
      : row.delayed ? "Waiting for the next retry." : row.waiting ? "Waiting for customer confirmation."
      : row.misplaced ? "Check the assigned branch." : row.adjustments ? "Waiting for stock adjustments."
      : outstanding ? "Waiting for cloud confirmation." : null,
    pending: Number(row.pending), oldest: row.oldest as number | null,
    customers: Number(row.customers), review: Number(row.review), waiting: Number(row.waiting),
    seq: String(row.seq), misplaced: Boolean(row.misplaced), outstanding,
    blocked: outstanding > 0 || Boolean(row.misplaced || row.adjustments),
  };
}

export type DeliveryStream="cash"|"store_work"|"workday";

// Only queue metadata crosses the status boundary. Do not send receipt proofs,
// cash amounts, customer names or server exception text to the settings card.
export async function deliveryQueues(c:Pick<PoolClient,"query">,scope:{businessId:number;locationId:number;generation:number}) {
  const {rows}=await c.query(`
    WITH queued AS (
      SELECT 'cash' AS stream,o.recorded_at,d.needs_review
        FROM cash_delivery d JOIN cash_outcomes o USING(origin) JOIN cash_holds h USING(origin)
        JOIN cash_authority g ON g.id=h.grant_id
        WHERE h.business_id=$1 AND h.location_id=$2 AND g.generation=$3 AND d.confirmed_at IS NULL
      UNION ALL
      SELECT 'store_work',o.recorded_at,d.needs_review
        FROM store_delivery d JOIN store_work w USING(id) JOIN store_decisions o USING(id)
        WHERE w.business_id=$1 AND w.location_id=$2 AND w.generation=$3 AND d.confirmed_at IS NULL
      UNION ALL
      SELECT 'workday',h.recorded_at,false FROM shift_history h LEFT JOIN shift_delivery d USING(event_id)
        WHERE h.business_id=$1 AND h.location_id=$2 AND h.generation=$3 AND d.event_id IS NULL
    )
    SELECT stream,count(*)::int AS pending,bool_or(needs_review) AS review,
      greatest(0,floor(extract(epoch FROM now()-min(recorded_at))))::int AS age
    FROM queued GROUP BY stream`,[scope.businessId,scope.locationId,scope.generation]);
  return new Map(rows.map(row=>[String(row.stream),{
    pending:Number(row.pending),oldestAgeSeconds:Number(row.age),
    queueReason:row.review ? "Manager review required." : "Waiting for cloud confirmation.",
  }]));
}
