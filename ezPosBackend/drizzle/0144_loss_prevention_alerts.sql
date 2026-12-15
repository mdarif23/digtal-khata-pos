CREATE TABLE loss_prevention_rules (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  location_id integer,
  rule_key varchar(40) NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  settings jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  effective_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by integer NOT NULL REFERENCES users(id),
  CONSTRAINT loss_prevention_rules_scoped_uq UNIQUE (business_id, id),
  CONSTRAINT loss_prevention_rules_location_fk FOREIGN KEY (location_id, business_id) REFERENCES locations(id, business_id)
);
CREATE UNIQUE INDEX loss_prevention_rules_scope_uq ON loss_prevention_rules (business_id, rule_key, coalesce(location_id, 0));
CREATE INDEX loss_prevention_rules_enabled_idx ON loss_prevention_rules (business_id, rule_key) WHERE enabled;
--> statement-breakpoint
CREATE TABLE loss_prevention_alerts (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  rule_id integer NOT NULL,
  location_id integer,
  fingerprint varchar(64) NOT NULL,
  rule_revision integer NOT NULL CHECK (rule_revision >= 1),
  rule_snapshot jsonb NOT NULL,
  severity smallint NOT NULL CHECK (severity BETWEEN 0 AND 4),
  status varchar(20) NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','acknowledged','under_review','escalated','resolved','dismissed','false_positive')),
  reviewer_user_id integer,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  occurrence_count integer NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  reviewed_at timestamptz,
  CONSTRAINT loss_prevention_alerts_scoped_uq UNIQUE (business_id, rule_id, id),
  CONSTRAINT loss_prevention_alerts_rule_fk FOREIGN KEY (business_id, rule_id) REFERENCES loss_prevention_rules(business_id, id),
  CONSTRAINT loss_prevention_alerts_location_fk FOREIGN KEY (location_id, business_id) REFERENCES locations(id, business_id),
  CONSTRAINT loss_prevention_alerts_reviewer_fk FOREIGN KEY (reviewer_user_id, business_id) REFERENCES business_memberships(user_id, business_id),
  CONSTRAINT loss_prevention_alerts_seen_check CHECK (last_seen_at >= first_seen_at)
);
CREATE UNIQUE INDEX loss_prevention_alerts_open_uq ON loss_prevention_alerts (business_id, rule_id, fingerprint)
  WHERE status IN ('new','acknowledged','under_review','escalated');
CREATE INDEX loss_prevention_alerts_fingerprint_idx ON loss_prevention_alerts (business_id, rule_id, fingerprint, last_seen_at DESC);
CREATE INDEX loss_prevention_alerts_queue_idx ON loss_prevention_alerts (business_id, status, severity DESC, last_seen_at DESC, id DESC);
CREATE INDEX loss_prevention_alerts_location_queue_idx ON loss_prevention_alerts (business_id, location_id, status, severity DESC, last_seen_at DESC, id DESC);
--> statement-breakpoint
CREATE TABLE loss_prevention_alert_occurrences (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  rule_id integer NOT NULL,
  alert_id integer NOT NULL,
  audit_event_id integer,
  source_key varchar(120) NOT NULL,
  evidence jsonb NOT NULL,
  detected_at timestamptz NOT NULL,
  CONSTRAINT loss_prevention_alert_occurrences_source_uq UNIQUE (business_id, rule_id, source_key),
  CONSTRAINT loss_prevention_alert_occurrences_alert_fk FOREIGN KEY (business_id, rule_id, alert_id) REFERENCES loss_prevention_alerts(business_id, rule_id, id),
  CONSTRAINT loss_prevention_alert_occurrences_audit_fk FOREIGN KEY (audit_event_id, business_id) REFERENCES audit_log(id, business_id)
);
CREATE INDEX loss_prevention_alert_occurrences_alert_idx ON loss_prevention_alert_occurrences (business_id, rule_id, alert_id, id DESC);
