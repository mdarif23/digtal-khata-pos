CREATE INDEX commission_entries_original_idx ON commission_entries (business_id, original_entry_id)
  WHERE original_entry_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX commission_entries_correction_idx ON commission_entries (business_id, correction_of_entry_id)
  WHERE correction_of_entry_id IS NOT NULL;
