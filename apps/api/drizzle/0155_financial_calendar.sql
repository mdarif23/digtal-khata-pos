ALTER TABLE "sales"
  ADD COLUMN "collection_due_date" date,
  ADD COLUMN "collection_due_evidence" varchar(500),
  ADD CONSTRAINT "sales_collection_due_pair_ck" CHECK (("collection_due_date" IS NULL) = ("collection_due_evidence" IS NULL));
--> statement-breakpoint
ALTER TABLE "payroll_periods"
  ADD COLUMN "payment_due_date" date,
  ADD COLUMN "payment_due_evidence" varchar(500),
  ADD CONSTRAINT "payroll_periods_due_pair_ck" CHECK (("payment_due_date" IS NULL) = ("payment_due_evidence" IS NULL));
--> statement-breakpoint
ALTER TABLE "sslcommerz_payouts"
  ADD COLUMN "expected_deposit_date" date,
  ADD COLUMN "expected_deposit_evidence" varchar(500),
  ADD CONSTRAINT "payouts_expected_deposit_pair_ck" CHECK (("expected_deposit_date" IS NULL) = ("expected_deposit_evidence" IS NULL));
--> statement-breakpoint
ALTER TABLE "expenses"
  ADD COLUMN "expense_template_id" integer,
  ADD COLUMN "recurrence_date" date,
  ADD CONSTRAINT "expenses_recurrence_pair_ck" CHECK (("expense_template_id" IS NULL) = ("recurrence_date" IS NULL)),
  ADD CONSTRAINT "expenses_recurrence_template_fk" FOREIGN KEY ("expense_template_id", "business_id") REFERENCES "expense_templates" ("id", "business_id"),
  ADD CONSTRAINT "expenses_recurrence_occurrence_uq" UNIQUE ("business_id", "expense_template_id", "recurrence_date");
--> statement-breakpoint
-- Recover associations only where the generator's audit identifies one
-- expense for one template occurrence and agrees with the recorded date.
WITH candidates AS (
  SELECT DISTINCT e.business_id, e.id AS expense_id, t.id AS template_id, e.expense_date AS occurrence
  FROM audit_log a
  JOIN expenses e ON e.business_id = a.business_id AND e.id = a.entity_id
  JOIN expense_templates t ON t.business_id = e.business_id AND t.id::text = a.metadata->>'templateId'
  WHERE a.action = 'expense.generate' AND a.entity_type = 'expense'
    AND e.expense_date::text = a.metadata->>'period'
), safe AS (
  SELECT *, count(*) OVER (PARTITION BY business_id, expense_id) AS expense_matches,
    count(*) OVER (PARTITION BY business_id, template_id, occurrence) AS occurrence_matches
  FROM candidates
)
UPDATE expenses e SET expense_template_id = s.template_id, recurrence_date = s.occurrence
FROM safe s WHERE e.business_id = s.business_id AND e.id = s.expense_id
  AND s.expense_matches = 1 AND s.occurrence_matches = 1;
