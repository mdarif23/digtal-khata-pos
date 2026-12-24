CREATE TABLE store_branch_limits (
  business_id integer NOT NULL, location_id integer NOT NULL, ceiling numeric(12,2) NOT NULL
    CHECK (ceiling>0 AND ceiling<=50000), updated_by integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(business_id,location_id)
);

-- Serial inventory never enters the offline checkout budget. Freeze the
-- specific branch/variant while the store counts its serialized units.
CREATE FUNCTION guard_store_serial_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM store_runtime WHERE singleton AND profile='cloud') THEN
    IF TG_OP<>'INSERT' AND EXISTS(
      SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
      WHERE w.business_id=OLD.business_id AND w.location_id=OLD.location_id AND w.target=OLD.variant_id
      AND w.kind='count' AND w.terms->'allowance'->>'tracking'='serial' AND d.id IS NULL
      AND w.id::text IS DISTINCT FROM current_setting('ezpos.work_id',true))
    THEN RAISE EXCEPTION 'Serialized stock reserved for branch count' USING ERRCODE='23514'; END IF;
    IF TG_OP<>'DELETE' AND EXISTS(
      SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
      WHERE w.business_id=NEW.business_id AND w.location_id=NEW.location_id AND w.target=NEW.variant_id
      AND w.kind='count' AND w.terms->'allowance'->>'tracking'='serial' AND d.id IS NULL
      AND w.id::text IS DISTINCT FROM current_setting('ezpos.work_id',true))
    THEN RAISE EXCEPTION 'Serialized stock reserved for branch count' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER store_count_serial BEFORE INSERT OR UPDATE OR DELETE ON serial_numbers FOR EACH ROW EXECUTE FUNCTION guard_store_serial_count();
CREATE TRIGGER store_count_stock BEFORE INSERT OR UPDATE OR DELETE ON inventory_stock FOR EACH ROW EXECUTE FUNCTION guard_store_serial_count();
