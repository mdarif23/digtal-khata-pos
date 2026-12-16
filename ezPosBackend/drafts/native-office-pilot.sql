-- Optional connected reports and commerce pilot. Apply on the test cloud database only.
BEGIN;
CREATE TABLE IF NOT EXISTS native_office_operations (
  op uuid PRIMARY KEY,
  owner_hash text NOT NULL,
  business_id integer NOT NULL REFERENCES businesses,
  location_id integer NOT NULL REFERENCES locations,
  terminal_id integer NOT NULL REFERENCES pos_terminals,
  user_id integer NOT NULL REFERENCES users,
  action text NOT NULL,
  request_hash text NOT NULL,
  receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS native_office_origin ON native_office_operations(business_id,location_id,created_at);
COMMIT;
