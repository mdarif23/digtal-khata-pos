ALTER TABLE webhook_endpoints ADD COLUMN staged_key jsonb, ADD COLUMN staged_verified timestamptz, ADD COLUMN retired_key jsonb, ADD COLUMN retire_at timestamptz, ADD COLUMN staged_at timestamptz;
--> statement-breakpoint
CREATE TABLE webhook_throttle (endpoint_id integer PRIMARY KEY REFERENCES webhook_endpoints(id) ON DELETE CASCADE, bucket timestamptz NOT NULL, used integer NOT NULL);
CREATE INDEX webhook_live_metrics ON webhook_deliveries(business_id,endpoint_id,created_at DESC);
