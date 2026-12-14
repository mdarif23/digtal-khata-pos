CREATE INDEX webhook_payload_retention ON webhook_deliveries(created_at) WHERE redacted_at IS NULL AND status<>'pending';
CREATE INDEX webhook_expired_attempts ON webhook_delivery_attempts(finished_at);
