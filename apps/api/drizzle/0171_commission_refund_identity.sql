DROP INDEX commission_entries_reversal_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX commission_entries_reversal_uq ON commission_entries (business_id, sale_id, salesperson_user_id, rule_id, refund_id)
  WHERE refund_id IS NOT NULL AND original_entry_id IS NULL;
