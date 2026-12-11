ALTER TABLE commission_settlements
  ADD COLUMN settled_on date,
  ADD COLUMN reversed_at timestamptz,
  ADD COLUMN reversal_reason text,
  ADD COLUMN reversal_expense_credit numeric(14,2);
--> statement-breakpoint
CREATE TABLE commission_action_batches (
  business_id integer NOT NULL REFERENCES businesses(id),
  client_key uuid NOT NULL,
  request_hash text NOT NULL,
  result_ids jsonb NOT NULL,
  CONSTRAINT commission_action_batches_key_uq UNIQUE(business_id,client_key)
);
