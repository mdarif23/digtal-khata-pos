ALTER TABLE commission_rules
  ADD COLUMN family_id integer,
  ADD COLUMN review_state varchar(20) NOT NULL DEFAULT 'published',
  ADD COLUMN effective_on date,
  ADD COLUMN authored_by integer REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT commission_rules_review_state_ck CHECK (review_state IN ('draft', 'in_review', 'published', 'archived')),
  DROP CONSTRAINT commission_rules_method_check,
  ADD CONSTRAINT commission_rules_method_check CHECK (calc_method IN ('percentage_of_sales', 'fixed_per_sale', 'percentage_of_profit', 'fixed_per_unit', 'percentage_of_contribution'));
--> statement-breakpoint
WITH RECURSIVE lineage AS (
  SELECT id, business_id, id AS family_id FROM commission_rules WHERE previous_rule_id IS NULL
  UNION ALL
  SELECT revision.id, revision.business_id, lineage.family_id
  FROM commission_rules revision JOIN lineage
    ON revision.previous_rule_id = lineage.id AND revision.business_id = lineage.business_id
)
UPDATE commission_rules revision
SET family_id = CASE WHEN revision.id = lineage.family_id THEN NULL ELSE lineage.family_id END,
    effective_on = greatest((revision.created_at AT TIME ZONE business.timezone)::date, (revision.policy->>'startsOn')::date)
FROM lineage, businesses business
WHERE revision.id = lineage.id AND business.id = revision.business_id;
--> statement-breakpoint
CREATE INDEX commission_rules_family_idx ON commission_rules (business_id, family_id, effective_on);
--> statement-breakpoint
ALTER TABLE commission_entries DROP CONSTRAINT commission_entries_method_check,
  ADD CONSTRAINT commission_entries_method_check CHECK (calc_method IN ('percentage_of_sales', 'fixed_per_sale', 'percentage_of_profit', 'fixed_per_unit', 'percentage_of_contribution'));
