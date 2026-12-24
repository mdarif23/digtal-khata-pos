ALTER TABLE stock_transfer_exceptions ADD COLUMN resolution_kind varchar(16),
  ADD CONSTRAINT stock_transfer_exception_resolution_kind_check
    CHECK (resolution_kind IN ('written_off', 'received', 'returned'));
--> statement-breakpoint
UPDATE stock_transfer_exceptions SET resolution_kind = 'written_off' WHERE resolved_at IS NOT NULL;
