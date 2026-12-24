-- Optional cloud pilot only. A fenced request cannot commit on delayed delivery.
BEGIN;
CREATE TABLE IF NOT EXISTS native_register_operations (
  op uuid PRIMARY KEY,
  owner_hash text NOT NULL,
  business_id integer NOT NULL REFERENCES businesses,
  location_id integer NOT NULL REFERENCES locations,
  terminal_id integer NOT NULL REFERENCES pos_terminals,
  user_id integer NOT NULL REFERENCES users,
  shift_id integer REFERENCES register_sessions,
  action text NOT NULL CHECK (action IN ('open','close','cash_in','cash_out','customer','collect','cancelled')),
  request_hash text NOT NULL,
  receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS native_register_shift ON native_register_operations(business_id,location_id,shift_id);
COMMIT;
