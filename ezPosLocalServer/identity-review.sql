-- Phase 02 support check after migration 0242. Run separately on each side.
-- Keep the result internal. No passwords, code digests or machine keys are selected.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT current_timestamp AS observed_at, profile, business_id, location_id,
       agent_id, generation, valid_until, verified_at,
       CASE WHEN profile='store' THEN recovery END AS recovery,
       CASE WHEN profile='store' AND verified_at IS NOT NULL THEN least(valid_until, verified_at + interval '24 hours') END AS verify_before
FROM store_runtime WHERE singleton;

SELECT business_id, location_id, id AS terminal_id, name, status,
       CASE WHEN is_sync_agent THEN 'server' ELSE 'counter' END AS device_role,
       server_generation, bridge_id, credential_expires_at,
       station_hash IS NOT NULL AND station_expires_at > now() AS station_current,
       station_expires_at, last_seen_at
FROM pos_terminals ORDER BY business_id, location_id, id;

-- Compare each variant after the store has drained all pending work.
SELECT business_id, location_id, generation, variant_id, remaining
FROM store_budget ORDER BY business_id, location_id, generation, variant_id;

SELECT user_id, expires_at, expires_at > now() AS current_grant
FROM store_access ORDER BY expires_at;

SELECT business_id, location_id, action, target_id, actor_id, generation, created_at
FROM store_events ORDER BY id DESC LIMIT 100;
COMMIT;
