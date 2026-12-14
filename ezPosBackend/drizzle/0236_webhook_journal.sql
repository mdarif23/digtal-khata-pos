ALTER TABLE webhook_endpoints ADD COLUMN name varchar(100), ADD COLUMN description varchar(300),
 ADD COLUMN revision integer NOT NULL DEFAULT 1, ADD COLUMN verified_at timestamptz,
 ADD COLUMN archived_at timestamptz, ADD COLUMN location_id integer REFERENCES locations(id),
 ADD COLUMN environment text NOT NULL DEFAULT 'live', ADD COLUMN key_version integer NOT NULL DEFAULT 1,
 ADD COLUMN verify_required boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE webhook_deliveries ADD COLUMN event_id text, ADD COLUMN endpoint_revision integer NOT NULL DEFAULT 1,
 ADD COLUMN redacted_at timestamptz;
--> statement-breakpoint
CREATE TABLE webhook_events (
 business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE, id text NOT NULL,
 event text NOT NULL, occurred_at timestamptz NOT NULL, source_site integer,
 test boolean NOT NULL, PRIMARY KEY(business_id,id));
--> statement-breakpoint
UPDATE webhook_deliveries SET event_id=coalesce(payload#>>'{__event,id}','delivery_'||id);
--> statement-breakpoint
INSERT INTO webhook_events SELECT business_id,event_id,event,coalesce(created_at,now()),(payload#>>'{__event,site}')::integer,
 coalesce(payload->>'test'='true',false) FROM webhook_deliveries ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE UNIQUE INDEX webhook_event_destination ON webhook_deliveries(business_id,endpoint_id,event_id);
--> statement-breakpoint
CREATE INDEX webhook_due_live ON webhook_deliveries(next_attempt_at,endpoint_id,id) WHERE status='pending';
--> statement-breakpoint
CREATE INDEX webhook_history_page ON webhook_deliveries(business_id,endpoint_id,id DESC);
--> statement-breakpoint
CREATE TABLE webhook_delivery_attempts(
 id uuid PRIMARY KEY,business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 delivery_id integer NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE, attempt integer NOT NULL,
 replay integer NOT NULL, started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
 outcome text NOT NULL DEFAULT 'sending',http_status integer, duration_ms integer, problem text);
CREATE INDEX webhook_attempt_history ON webhook_delivery_attempts(business_id,delivery_id,started_at);
--> statement-breakpoint
CREATE TABLE webhook_worker_status(worker text PRIMARY KEY, heartbeat timestamptz NOT NULL);
--> statement-breakpoint
CREATE FUNCTION webhook_event_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 SELECT revision INTO NEW.endpoint_revision FROM webhook_endpoints
 WHERE business_id=NEW.business_id AND id=NEW.endpoint_id AND status<>'archived' FOR SHARE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 NEW.event_id:=coalesce(NEW.payload#>>'{__event,id}','delivery_'||NEW.id);
 INSERT INTO webhook_events VALUES (NEW.business_id,NEW.event_id,NEW.event,coalesce(NEW.created_at,now()),
 (NEW.payload#>>'{__event,site}')::integer,coalesce(NEW.payload->>'test'='true',false)) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER webhook_identity BEFORE INSERT ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION webhook_event_identity();
--> statement-breakpoint
CREATE FUNCTION webhook_attempt_log() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.lease_id IS NOT NULL AND (OLD.lease_id IS DISTINCT FROM NEW.lease_id OR NEW.status<>'pending') THEN
 UPDATE webhook_delivery_attempts SET finished_at=clock_timestamp(),
 duration_ms=greatest(0,least(2147483647,extract(epoch FROM clock_timestamp()-started_at)*1000))::int,
 outcome=CASE WHEN NEW.lease_id IS NOT NULL AND NEW.status='pending' THEN 'interrupted'
 WHEN NEW.status='pending' THEN 'retry' ELSE NEW.status END,
 http_status=CASE WHEN NEW.lease_id IS NULL THEN NEW.response_status END,
 problem=CASE WHEN NEW.lease_id IS NULL THEN NEW."lastError" END WHERE id=OLD.lease_id;
 END IF;
 IF NEW.lease_id IS NOT NULL AND NEW.lease_id IS DISTINCT FROM OLD.lease_id THEN
 INSERT INTO webhook_delivery_attempts(id,business_id,delivery_id,attempt,replay)
 VALUES(NEW.lease_id,NEW.business_id,NEW.id,NEW.attempts+1,NEW.replay_count);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER webhook_attempt AFTER UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION webhook_attempt_log();
