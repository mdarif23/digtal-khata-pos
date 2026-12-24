-- Disposable migrated test database only. One session, no application traffic.
-- psql -X -v ON_ERROR_STOP=1 -d ezpos_test -f workdayLoad.fixture.sql
BEGIN;
DO $$ BEGIN
  IF current_database()<>'ezpos_test' THEN RAISE EXCEPTION 'test database required'; END IF;
END $$;
CREATE TEMP TABLE bench_activity (LIKE branch_activity INCLUDING ALL) ON COMMIT DROP;
CREATE TEMP TABLE bench_health (LIKE store_health INCLUDING ALL) ON COMMIT DROP;
CREATE TEMP TABLE bench_samples (ms double precision) ON COMMIT DROP;
INSERT INTO bench_activity (business_id,location_id,xid,kind,ref)
SELECT 1,1+i%10,i/100+1,'stock',i FROM generate_series(1,100000) AS i;
ANALYZE bench_activity;
DO $$
DECLARE started timestamptz; n int; affected int; writes int:=0;
BEGIN
  FOR i IN 1..1000 LOOP
    started:=clock_timestamp();
    SELECT count(*) INTO n FROM (
      SELECT * FROM bench_activity
      WHERE business_id=1 AND location_id=1+i%10 AND (xid,seq)>(1+i%970,0)
        AND xid < pg_snapshot_xmin(pg_current_snapshot())::text::numeric
      ORDER BY xid,seq LIMIT 100
    ) page;
    IF n<>100 THEN RAISE EXCEPTION 'Incomplete page. Check the test cluster transaction horizon.'; END IF;
    INSERT INTO bench_samples VALUES(1000*extract(epoch FROM clock_timestamp()-started));
    INSERT INTO bench_health AS h(business_id,location_id,generation,summary)
      VALUES(1,1+i%10,1,'{"pending":1}')
      ON CONFLICT (business_id,location_id) DO UPDATE SET summary=excluded.summary,sampled_at=now()
      WHERE h.summary IS DISTINCT FROM excluded.summary OR h.generation<>1 OR h.sampled_at<now()-interval '45 seconds';
    GET DIAGNOSTICS affected=ROW_COUNT;
    writes:=writes+affected;
  END LOOP;
  IF writes<>10 THEN RAISE EXCEPTION 'Unexpected heartbeat writes %',writes; END IF;
  RAISE NOTICE '1000 identical reports across ten branches produced % inserted or updated rows',writes;
END $$;
SELECT count(*) AS pages,percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS median_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95_ms FROM bench_samples;
ROLLBACK;
