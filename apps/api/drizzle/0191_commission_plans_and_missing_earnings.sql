CREATE TABLE commission_plans (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  name varchar(120) NOT NULL,
  UNIQUE (id,business_id),
  UNIQUE (business_id,name)
);
--> statement-breakpoint
CREATE TABLE commission_plan_versions (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  plan_id integer NOT NULL,
  state varchar(16) NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','in_review','published')),
  effective_on date NOT NULL,
  authored_by integer NOT NULL REFERENCES users(id),
  published_by integer REFERENCES users(id),
  published_at timestamptz,
  configuration jsonb NOT NULL,
  rule_ids jsonb NOT NULL DEFAULT '[]',
  FOREIGN KEY (plan_id,business_id) REFERENCES commission_plans(id,business_id),
  CHECK ((state='published')=(published_at IS NOT NULL AND published_by IS NOT NULL)),
  CHECK (published_by IS NULL OR published_by <> authored_by)
);
--> statement-breakpoint
CREATE UNIQUE INDEX commission_plan_open_version_uq ON commission_plan_versions(plan_id) WHERE state<>'published';
--> statement-breakpoint
CREATE INDEX commission_plan_versions_business_idx ON commission_plan_versions(business_id,plan_id,id);
--> statement-breakpoint
ALTER TABLE commission_rules ADD COLUMN plan_id integer;
--> statement-breakpoint
ALTER TABLE commission_rules ADD FOREIGN KEY (plan_id,business_id) REFERENCES commission_plans(id,business_id);
--> statement-breakpoint
ALTER TABLE commission_disputes ADD COLUMN sale_id integer;
--> statement-breakpoint
UPDATE commission_disputes d SET sale_id=e.sale_id FROM commission_entries e
WHERE e.business_id=d.business_id AND e.id=d.entry_id;
--> statement-breakpoint
ALTER TABLE commission_disputes ALTER COLUMN sale_id SET NOT NULL, ALTER COLUMN entry_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE commission_disputes ADD FOREIGN KEY (sale_id,business_id) REFERENCES sales(id,business_id);
--> statement-breakpoint
CREATE UNIQUE INDEX commission_disputes_open_missing_uq ON commission_disputes(business_id,sale_id,user_id)
WHERE entry_id IS NULL AND resolved_at IS NULL;
