-- Optional pilot, applied separately on each receiving API. No stock or money on handoff.
BEGIN;
CREATE TABLE IF NOT EXISTS counter_baskets (
  id uuid PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses,
  location_id integer NOT NULL REFERENCES locations,
  kind text NOT NULL CHECK(kind IN ('held','scanner')),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  state text NOT NULL CHECK(state IN ('waiting','claimed','paid','cancelled')),
  source text,
  source_terminal integer REFERENCES pos_terminals,
  source_user integer REFERENCES users,
  receiver text,
  receiver_terminal integer REFERENCES pos_terminals,
  receiver_user integer REFERENCES users,
  shift_id integer REFERENCES register_sessions,
  pair_digest text UNIQUE,
  pair_until timestamptz,
  disconnected boolean NOT NULL DEFAULT false,
  lines jsonb NOT NULL DEFAULT '[]',
  review jsonb,
  payment_key text UNIQUE,
  sale_id integer UNIQUE REFERENCES sales,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '30 minutes',
  CHECK ((state='paid')=(sale_id IS NOT NULL)),
  CHECK ((review IS NULL)=(payment_key IS NULL))
);
CREATE INDEX IF NOT EXISTS counter_live ON counter_baskets(business_id,location_id,expires_at)
  WHERE state IN ('waiting','claimed');
CREATE TABLE IF NOT EXISTS counter_scans (
  event uuid PRIMARY KEY,
  basket uuid NOT NULL REFERENCES counter_baskets,
  source text NOT NULL,
  barcode text NOT NULL,
  ack jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
