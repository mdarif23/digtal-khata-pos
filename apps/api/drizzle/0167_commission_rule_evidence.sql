ALTER TABLE sale_items ADD COLUMN commission_revenue numeric(14,2), ADD COLUMN commission_cost numeric(14,2);
--> statement-breakpoint
ALTER TABLE commission_rules
  ADD COLUMN previous_rule_id integer REFERENCES commission_rules(id),
  ADD COLUMN policy jsonb NOT NULL DEFAULT '{}',
  DROP CONSTRAINT commission_rules_method_check,
  ADD CONSTRAINT commission_rules_method_check CHECK (calc_method IN ('percentage_of_sales', 'percentage_of_profit', 'fixed_per_sale', 'fixed_per_unit'));
--> statement-breakpoint
ALTER TABLE commission_entries
  ADD COLUMN evidence jsonb,
  ADD COLUMN original_entry_id integer REFERENCES commission_entries(id),
  ADD COLUMN adjustment_key varchar(80),
  DROP CONSTRAINT commission_entries_method_check,
  ADD CONSTRAINT commission_entries_method_check CHECK (calc_method IN ('percentage_of_sales', 'percentage_of_profit', 'fixed_per_sale', 'fixed_per_unit'));
--> statement-breakpoint
CREATE UNIQUE INDEX commission_entries_adjustment_key_uq
  ON commission_entries (business_id, original_entry_id, adjustment_key)
  WHERE adjustment_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX commission_rule_successor_uq ON commission_rules (previous_rule_id)
  WHERE previous_rule_id IS NOT NULL;
