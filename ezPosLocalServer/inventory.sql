-- Run with read-only access on the cloud for the terminal register, then on
-- each LAN database for the local queue. Cloud sales are not a LAN backlog.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT current_database() AS database_name, current_timestamp AS observed_at,
       l.business_id, l.id AS location_id, t.id AS terminal_id, t.name AS counter,
       t.status, t.is_sync_agent, t.paired_at, t.last_seen_at,
       (t.secret_hash IS NOT NULL) AS paired,
       count(t.id) FILTER (WHERE t.status = 'active' AND NOT t.is_sync_agent)
         OVER (PARTITION BY l.business_id, l.id) AS active_counters
FROM locations l
LEFT JOIN pos_terminals t ON t.business_id = l.business_id AND t.location_id = l.id
ORDER BY l.business_id, l.id, t.id;

-- LAN only. A zero count is explicit. Unknown values must be reconciled.
SELECT count(*) AS pending_receipts, coalesce(sum(final_total),0) AS known_value,
       count(*) FILTER (WHERE final_total IS NULL) AS missing_totals
FROM sales WHERE synced_at IS NULL AND status='completed' AND channel IN ('pos','offline');

SELECT business_id, location_id, terminal_id, channel, sync_attempts,
       count(*) AS pending_receipts, sum(final_total) AS known_value,
       count(*) FILTER (WHERE final_total IS NULL) AS missing_totals,
       min(purchase_date) AS oldest_sale, min(id) AS first_sale_id
FROM sales WHERE synced_at IS NULL AND status='completed' AND channel IN ('pos','offline')
GROUP BY business_id, location_id, terminal_id, channel, sync_attempts
ORDER BY business_id, location_id, terminal_id, channel, sync_attempts;

SELECT stream, last_push_at, last_pull_at, last_error IS NOT NULL AS needs_review
FROM sync_state ORDER BY stream;

COMMIT;
