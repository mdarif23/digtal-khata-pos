ALTER TABLE commission_entries ADD COLUMN event_key varchar(100);
--> statement-breakpoint
DROP INDEX commission_entries_sale_user_rule_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX commission_entries_sale_user_rule_uq ON commission_entries (business_id, sale_id, salesperson_user_id, rule_id)
  WHERE refund_id IS NULL AND status <> 'reversed' AND event_key IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX commission_entries_event_key_uq ON commission_entries (business_id, event_key) WHERE event_key IS NOT NULL;
--> statement-breakpoint
CREATE TABLE commission_incentives (
  id serial PRIMARY KEY, business_id integer NOT NULL REFERENCES businesses(id),
  name varchar(120) NOT NULL, start_on date NOT NULL, end_on date NOT NULL,
  member_user_ids jsonb NOT NULL, recipient_user_id integer REFERENCES users(id),
  target numeric(14,2) NOT NULL CHECK (target >= 0), bonus numeric(14,2) NOT NULL CHECK (bonus >= 0),
  tier_mode varchar(20) NOT NULL CHECK (tier_mode IN ('progressive', 'all_units')), tiers jsonb NOT NULL,
  reconciled_at timestamptz, CHECK (end_on >= start_on)
);
--> statement-breakpoint
CREATE INDEX commission_incentives_business_period_idx ON commission_incentives (business_id, end_on);
