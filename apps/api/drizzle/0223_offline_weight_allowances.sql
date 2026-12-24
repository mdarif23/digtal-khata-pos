-- Match checkout's three-decimal scale precision. Preserve existing grants.
ALTER TABLE offline_allocations
  ALTER COLUMN allocated_qty TYPE numeric(18, 3),
  ALTER COLUMN consumed_qty TYPE numeric(18, 3);
