CREATE TABLE ai_usage_requests (
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  actor_user_id integer REFERENCES users(id) ON DELETE SET NULL,
  provider varchar(64) NOT NULL,
  model varchar(64) NOT NULL,
  status varchar(16) NOT NULL,
  tokens bigint NOT NULL,
  cost_micros bigint NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY (business_id, request_id),
  CONSTRAINT ai_usage_requests_state_check CHECK (
    tokens >= 0 AND cost_micros >= 0 AND expires_at > created_at
    AND ((status = 'reserved' AND finished_at IS NULL)
      OR (status IN ('settled', 'indeterminate') AND finished_at IS NOT NULL))
  )
);
--> statement-breakpoint
CREATE INDEX ai_usage_requests_business_created_idx ON ai_usage_requests (business_id, created_at);
