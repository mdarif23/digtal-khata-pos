-- Connected native registers only. Apply outside the regular migration chain.
BEGIN;
CREATE TABLE IF NOT EXISTS native_trade_operations (
  op uuid PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses,
  location_id integer NOT NULL REFERENCES locations,
  terminal_id integer NOT NULL REFERENCES pos_terminals,
  user_id integer NOT NULL REFERENCES users,
  shift_id integer REFERENCES register_sessions,
  owner_hash text NOT NULL,
  request_hash text NOT NULL,
  action text NOT NULL CHECK (action IN ('due','card','bangla_qr','return','exchange','void','cancelled')),
  receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS native_trade_shift ON native_trade_operations (business_id,shift_id);
COMMIT;
