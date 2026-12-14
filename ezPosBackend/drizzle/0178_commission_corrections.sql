ALTER TABLE commission_entries ADD COLUMN correction_of_entry_id integer;
--> statement-breakpoint
ALTER TABLE commission_entries ADD CONSTRAINT commission_correction_origin_business_fk
  FOREIGN KEY (correction_of_entry_id, business_id) REFERENCES commission_entries(id, business_id);
