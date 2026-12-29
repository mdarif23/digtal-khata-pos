-- Existing and native allowances have no browser that can attest to queue drainage.
ALTER TABLE offline_allocations ADD COLUMN browser_cache_id uuid;
