ALTER TABLE commission_disputes
  ADD COLUMN state varchar(24) NOT NULL DEFAULT 'submitted',
  ADD COLUMN reviewer_user_id integer REFERENCES users(id),
  ADD COLUMN reason_code varchar(32),
  ADD COLUMN supporting_information text,
  ADD COLUMN review_history jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN adjustment_entry_id integer;
--> statement-breakpoint
UPDATE commission_disputes SET state='resolved', reviewer_user_id=resolved_by WHERE resolved_at IS NOT NULL;
--> statement-breakpoint
ALTER TABLE commission_disputes
  ADD CHECK (state IN ('submitted','under_review','information_required','approved','rejected','resolved')),
  ADD CHECK ((state='resolved') = (resolved_at IS NOT NULL)),
  ADD FOREIGN KEY (adjustment_entry_id,business_id) REFERENCES commission_entries(id,business_id);
--> statement-breakpoint
ALTER TABLE businesses ADD COLUMN commission_close_requires_review boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE commission_period_reviews (
  business_id integer NOT NULL REFERENCES businesses(id),
  start_on date NOT NULL,
  end_on date NOT NULL,
  evidence_hash text NOT NULL,
  requested_by integer NOT NULL REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved_by integer REFERENCES users(id),
  approved_at timestamptz,
  PRIMARY KEY (business_id,start_on,end_on),
  CHECK (end_on >= start_on),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (approved_by IS NULL OR approved_by<>requested_by)
);
