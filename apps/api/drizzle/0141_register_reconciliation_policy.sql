ALTER TABLE pos_settings ADD COLUMN register_reconciliation_policy jsonb;
--> statement-breakpoint
ALTER TABLE register_reconciliations
  ADD COLUMN kind varchar(16) NOT NULL DEFAULT 'mid_shift',
  ADD COLUMN shift_started_at timestamptz,
  ADD COLUMN source_count_id integer,
  ADD COLUMN request_id uuid,
  ADD CONSTRAINT register_counts_id_business_session_uq UNIQUE (id, business_id, session_id),
  ADD CONSTRAINT register_counts_kind_check CHECK (
    (kind = 'mid_shift' AND source_count_id IS NULL)
    OR (kind = 'closing' AND shift_started_at IS NOT NULL AND source_count_id IS NULL)
    OR (kind = 'recount' AND shift_started_at IS NOT NULL AND source_count_id IS NOT NULL AND request_id IS NOT NULL)
  ),
  DROP CONSTRAINT IF EXISTS register_reconciliations_amount_check,
  ADD CONSTRAINT register_reconciliations_amount_check CHECK (counted_cash >= 0);
--> statement-breakpoint
ALTER TABLE register_reconciliations ADD CONSTRAINT register_counts_original_fk
  FOREIGN KEY (source_count_id, business_id, session_id)
  REFERENCES register_reconciliations (id, business_id, session_id);
--> statement-breakpoint
CREATE UNIQUE INDEX register_counts_closing_shift_uq
  ON register_reconciliations (business_id, session_id, shift_started_at) WHERE kind = 'closing';
--> statement-breakpoint
CREATE UNIQUE INDEX register_counts_request_uq
  ON register_reconciliations (business_id, session_id, request_id) WHERE request_id IS NOT NULL;
