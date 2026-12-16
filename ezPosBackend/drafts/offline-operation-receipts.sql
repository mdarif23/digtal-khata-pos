-- Phase 04 rehearsal only. Outside the migration journal pending owner review.
-- No backfill from invoice numbers or provisional receipt prefixes.
CREATE TABLE offline_operation_receipts (
  business_id integer NOT NULL,
  operation_id varchar(120) NOT NULL,
  operation_type text NOT NULL CHECK (operation_type IN
    ('sale.create','customer.create','drawer.open','drawer.movement','drawer.close','return.create')),
  version smallint NOT NULL CHECK (version = 1),
  location_id integer NOT NULL,
  terminal_id integer NOT NULL,
  cashier_id integer NOT NULL,
  source_device text NOT NULL,
  destination text NOT NULL,
  register_session_id integer,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  dependencies jsonb NOT NULL CHECK (jsonb_typeof(dependencies) = 'array'),
  created_at timestamptz NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'
    AND result ? 'opId' AND result->>'opId' = operation_id
    AND result ? 'status' AND result->>'status' IN ('applied','duplicate')),
  PRIMARY KEY (business_id, operation_id)
);
CREATE FUNCTION preserve_offline_operation_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Accepted offline operations are immutable';
END;
$$;
CREATE TRIGGER offline_operation_history BEFORE UPDATE OR DELETE ON offline_operation_receipts
  FOR EACH ROW EXECUTE FUNCTION preserve_offline_operation_receipt();
