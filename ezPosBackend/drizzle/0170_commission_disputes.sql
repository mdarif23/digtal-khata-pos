CREATE TABLE commission_disputes (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  entry_id integer NOT NULL,
  user_id integer NOT NULL REFERENCES users(id),
  description text NOT NULL,
  resolution text,
  resolved_by integer REFERENCES users(id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commission_disputes_entry_business_fk FOREIGN KEY (entry_id, business_id) REFERENCES commission_entries(id, business_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX commission_disputes_open_entry_uq ON commission_disputes (business_id, entry_id) WHERE resolved_at IS NULL;
