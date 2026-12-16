-- Isolated lab only. One unreconciled response per cashier and installation.
CREATE TABLE IF NOT EXISTS native_basket_operations (
  op uuid PRIMARY KEY,
  owner_digest text NOT NULL,
  request_digest text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS native_basket_waiting
  ON native_basket_operations(owner_digest) WHERE acknowledged_at IS NULL;
