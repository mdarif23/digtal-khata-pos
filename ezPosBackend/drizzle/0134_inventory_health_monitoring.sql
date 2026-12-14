CREATE TABLE inventory_health_monitor_settings (
  business_id integer PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  settings jsonb NOT NULL,
  last_summary_day date
);
--> statement-breakpoint
CREATE TABLE inventory_health_snapshot_days (
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  local_day date NOT NULL,
  captured_at timestamptz NOT NULL,
  timezone text NOT NULL,
  currency text NOT NULL,
  methodology_version integer NOT NULL,
  location_ids integer[] NOT NULL,
  score integer,
  turnover double precision,
  PRIMARY KEY (business_id, local_day)
);
--> statement-breakpoint
CREATE TABLE inventory_health_snapshots (
  business_id integer NOT NULL,
  local_day date NOT NULL,
  location_id integer NOT NULL,
  metrics jsonb NOT NULL,
  PRIMARY KEY (business_id, location_id, local_day),
  FOREIGN KEY (business_id, local_day) REFERENCES inventory_health_snapshot_days(business_id, local_day) ON DELETE CASCADE,
  FOREIGN KEY (location_id, business_id) REFERENCES locations(id, business_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE inventory_health_alerts (
  business_id integer NOT NULL,
  location_id integer NOT NULL,
  kind text NOT NULL,
  subject text NOT NULL,
  evidence jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true,
  last_seen_at timestamptz NOT NULL,
  last_sent_at timestamptz,
  last_sent_fingerprint text,
  PRIMARY KEY (business_id, location_id, kind, subject),
  FOREIGN KEY (location_id, business_id) REFERENCES locations(id, business_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX inventory_health_alerts_active_idx ON inventory_health_alerts(business_id, location_id, last_seen_at DESC) WHERE active;
