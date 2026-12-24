-- Additive. An existing terminal remains compatible until explicitly enrolled.
ALTER TABLE pos_terminals
  ADD COLUMN server_generation integer,
  ADD COLUMN machine_id uuid,
  ADD COLUMN credential_expires_at timestamptz,
  ADD COLUMN bridge_id uuid,
  ADD COLUMN station_hash text,
  ADD COLUMN station_expires_at timestamptz;
CREATE UNIQUE INDEX one_active_server_machine ON pos_terminals(machine_id)
  WHERE is_sync_agent AND machine_id IS NOT NULL;
CREATE UNIQUE INDEX unique_bridge_identity ON pos_terminals(bridge_id) WHERE bridge_id IS NOT NULL;
ALTER TABLE refresh_tokens ADD COLUMN store_version uuid;

CREATE TABLE store_runtime (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  fingerprint uuid NOT NULL DEFAULT gen_random_uuid(),
  profile text CHECK (profile IN ('cloud','store')),
  business_id integer, location_id integer, agent_id integer,
  origin text, generation integer, machine_id uuid, credential text,
  valid_until timestamptz, verified_at timestamptz, recovery boolean NOT NULL DEFAULT true
);
INSERT INTO store_runtime (profile)
SELECT CASE WHEN EXISTS (SELECT 1 FROM sync_state WHERE stream='agent') THEN 'store'
            WHEN EXISTS (SELECT 1 FROM businesses) THEN 'cloud' END;

CREATE TABLE store_tickets (
  digest text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('server','rotate','replace','staff','station')),
  business_id integer NOT NULL, location_id integer NOT NULL,
  issued_by integer NOT NULL REFERENCES users(id),
  target_id integer, generation integer NOT NULL DEFAULT 0,
  budget_percent integer NOT NULL DEFAULT 0 CHECK (budget_percent BETWEEN 0 AND 100),
  expires_at timestamptz NOT NULL, used_at timestamptz, issued_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(location_id,business_id) REFERENCES locations(id,business_id)
);
CREATE TABLE store_access (
  user_id integer PRIMARY KEY REFERENCES users(id),
  password_hash text NOT NULL, expires_at timestamptz NOT NULL,
  version uuid NOT NULL DEFAULT gen_random_uuid(), grant_digest text NOT NULL
);
-- One bounded grant per branch and variant. Fencing never recreates a spent grant.
CREATE TABLE store_budget (
  business_id integer NOT NULL, location_id integer NOT NULL, variant_id integer NOT NULL,
  generation integer NOT NULL, remaining numeric(18,3) NOT NULL CHECK (remaining >= 0),
  PRIMARY KEY (business_id,location_id,variant_id)
);
CREATE TABLE store_events (
  id bigserial PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  actor_id integer NOT NULL, action text NOT NULL, target_id integer, generation integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
