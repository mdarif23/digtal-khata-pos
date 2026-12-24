-- Existing store rows are candidates for lookup only. A missing receipt is
-- never evidence that it is safe to sell the same stock a second time.
CREATE TABLE sync_legacy (
  kind text NOT NULL, business_id integer NOT NULL, local_id integer NOT NULL,
  had_uuid boolean NOT NULL, PRIMARY KEY (business_id,kind,local_id)
);
INSERT INTO sync_legacy
  SELECT 'customer',c.business_id,c.id,c.client_uuid IS NOT NULL FROM customers c
  JOIN store_runtime r ON r.profile='store' AND r.business_id=c.business_id;
INSERT INTO sync_legacy
  SELECT 'sale',s.business_id,s.id,false FROM sales s
  JOIN store_runtime r ON r.profile='store' AND r.business_id=s.business_id
  WHERE s.channel IN ('pos','offline') AND s.status='completed';

ALTER TABLE customers ALTER COLUMN client_uuid SET DEFAULT gen_random_uuid();
UPDATE customers SET client_uuid=gen_random_uuid() WHERE client_uuid IS NULL;
ALTER TABLE customers ALTER COLUMN client_uuid SET NOT NULL;
ALTER TABLE sales ADD COLUMN sync_uuid uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX sales_sync_uuid ON sales(sync_uuid);
ALTER TABLE pos_terminals ADD COLUMN event_protocol boolean NOT NULL DEFAULT false;

CREATE TABLE sync_delivery (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow','events','paused')),
  migrated boolean NOT NULL DEFAULT false, reason text, retry_at timestamptz
);
INSERT INTO sync_delivery(migrated) SELECT EXISTS(SELECT FROM sync_legacy);
CREATE SEQUENCE sync_event_sequence;
CREATE TABLE sync_outbox (
  event_id uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  generation integer NOT NULL, kind text NOT NULL CHECK (kind IN ('customer','sale')),
  local_id integer NOT NULL, entity_id uuid NOT NULL,
  seq bigint NOT NULL UNIQUE, dependency uuid REFERENCES sync_outbox(event_id),
  document jsonb NOT NULL, state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','waiting','sending','acknowledged','needs_review')),
  attempts integer NOT NULL DEFAULT 0, next_attempt timestamptz NOT NULL DEFAULT now(),
  lease_token uuid, lease_until timestamptz, last_error text, receipt jsonb, settled_at timestamptz,
  UNIQUE (business_id,kind,local_id), UNIQUE (business_id,kind,entity_id),
  CHECK ((state='acknowledged')=(receipt IS NOT NULL)),
  CHECK ((state='sending')=(lease_token IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX sync_delivery_due ON sync_outbox(next_attempt,seq) WHERE state IN ('pending','waiting','sending');
CREATE TABLE sync_inbox (
  business_id integer NOT NULL, location_id integer NOT NULL, agent_id integer NOT NULL,
  generation integer NOT NULL, event_id uuid NOT NULL, entity_id uuid NOT NULL,
  kind text NOT NULL, digest text NOT NULL, receipt jsonb NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(business_id,event_id), UNIQUE(business_id,kind,entity_id)
);
CREATE UNIQUE INDEX sync_inbox_sale ON sync_inbox(business_id, (receipt->>'remoteId')) WHERE kind='sale';
