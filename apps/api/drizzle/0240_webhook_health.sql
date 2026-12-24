CREATE TABLE webhook_monitor(
 endpoint_id integer PRIMARY KEY REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
 threshold integer NOT NULL DEFAULT 5, email boolean NOT NULL DEFAULT false, digest text NOT NULL DEFAULT 'off',
 incident text, checked timestamptz, next_report timestamptz, reconciled timestamptz, discrepancies jsonb);
CREATE INDEX webhook_event_journal_time ON webhook_events(business_id,occurred_at);
CREATE INDEX webhook_attempt_metrics ON webhook_delivery_attempts(business_id,started_at);
