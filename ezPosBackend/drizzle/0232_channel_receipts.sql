CREATE TABLE channel_operation_receipts (
  operation_id uuid PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  actor_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action varchar(48) NOT NULL,
  http_status smallint,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
