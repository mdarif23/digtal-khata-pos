-- Optional, disposable cloud pilot only. Not part of automatic migrations.
BEGIN;
CREATE TABLE IF NOT EXISTS android_offline_approvals (
  business_id integer NOT NULL REFERENCES businesses,
  location_id integer NOT NULL REFERENCES locations,
  terminal_id integer NOT NULL REFERENCES pos_terminals,
  user_id integer NOT NULL REFERENCES users,
  installation_id uuid NOT NULL,
  approved_by integer NOT NULL REFERENCES users,
  valid_until timestamptz NOT NULL,
  PRIMARY KEY (business_id,location_id,terminal_id,user_id,installation_id)
);
-- A request can be lost before reaching the server. A negative recovery
-- response must also prevent the delayed original from reserving later.
CREATE TABLE IF NOT EXISTS android_offline_cancellations (
  op uuid PRIMARY KEY,
  scope text NOT NULL,
  cancelled_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS android_offline_grants (
  op uuid PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses,
  location_id integer NOT NULL REFERENCES locations,
  terminal_id integer NOT NULL REFERENCES pos_terminals,
  user_id integer NOT NULL REFERENCES users,
  installation_id uuid NOT NULL,
  shift_id integer NOT NULL REFERENCES register_sessions,
  approved_by integer NOT NULL REFERENCES users,
  scope text NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  poisha integer NOT NULL CHECK (poisha BETWEEN 1 AND 200000),
  basket jsonb NOT NULL,
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','posted','confirmed','released')),
  sale_id integer UNIQUE REFERENCES sales,
  resolved_at timestamptz,
  CHECK (expires_at>issued_at AND expires_at<=issued_at+interval '4 hours'),
  CHECK ((state IN ('posted','confirmed'))=(sale_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS android_offline_outstanding ON android_offline_grants
  (business_id,location_id,terminal_id,shift_id) WHERE state IN ('ready','posted');
-- No other register client may wind down a drawer while the phone may still
-- own cash. Taking the shift row lock on issue serializes this check.
CREATE OR REPLACE FUNCTION android_offline_close_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status='open' AND NEW.status<>'open' AND EXISTS (
    SELECT FROM android_offline_grants WHERE shift_id=OLD.id AND state IN ('ready','posted')
  ) THEN
    RAISE EXCEPTION 'Reconcile Android receipts and return unused allowances before closing';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS android_offline_close_guard ON register_sessions;
CREATE TRIGGER android_offline_close_guard BEFORE UPDATE OF status ON register_sessions
  FOR EACH ROW EXECUTE FUNCTION android_offline_close_guard();
-- A terminal reset or another sync path must not release the stock securing
-- a ready ticket. Inspect final state so a matching sale or return can
-- consume the hold in the same transaction as the grant transition.
CREATE OR REPLACE FUNCTION android_offline_units_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE required numeric;
BEGIN
  SELECT coalesce(sum((line->>'quantity')::numeric),0) INTO required
    FROM android_offline_grants g CROSS JOIN LATERAL jsonb_array_elements(g.basket->'items') line
    WHERE g.terminal_id=OLD.terminal_id AND g.business_id=OLD.business_id
      AND g.location_id=OLD.location_id AND g.state='ready'
      AND (line->>'variantId')::integer=OLD.variant_id;
  IF required>0 AND NOT EXISTS (
    SELECT FROM offline_allocations WHERE terminal_id=OLD.terminal_id
      AND business_id=OLD.business_id AND location_id=OLD.location_id
      AND variant_id=OLD.variant_id AND status='active'
      AND allocated_qty-consumed_qty>=required
  ) THEN
    RAISE EXCEPTION 'Reconcile outstanding Android stock before changing this allocation';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS android_offline_units_guard ON offline_allocations;
CREATE CONSTRAINT TRIGGER android_offline_units_guard AFTER UPDATE OR DELETE ON offline_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.status='active')
  EXECUTE FUNCTION android_offline_units_guard();
COMMIT;
