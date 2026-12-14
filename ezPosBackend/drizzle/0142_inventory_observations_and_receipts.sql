ALTER TABLE pos_settings ADD COLUMN inventory_loss_policy jsonb;
--> statement-breakpoint
ALTER TABLE stock_count_lines
  ALTER COLUMN expected_quantity TYPE numeric(18,4),
  ALTER COLUMN counted_quantity TYPE numeric(18,4),
  ADD CONSTRAINT stock_count_lines_scoped_variant_uq UNIQUE (business_id, session_id, variant_id);
--> statement-breakpoint
CREATE TABLE stock_count_observations (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  session_id integer NOT NULL,
  variant_id integer NOT NULL,
  batch_id integer,
  previous_id integer,
  expected_quantity numeric(18,4) NOT NULL,
  counted_quantity numeric(18,4) NOT NULL,
  missing_serial_ids jsonb,
  reason text,
  counted_by integer NOT NULL REFERENCES users(id),
  counted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_count_observations_scope_id_uq UNIQUE (business_id, session_id, variant_id, id),
  CONSTRAINT stock_count_observation_line_fk FOREIGN KEY (business_id, session_id, variant_id)
    REFERENCES stock_count_lines(business_id, session_id, variant_id) ON DELETE CASCADE,
  CONSTRAINT stock_count_observation_previous_fk FOREIGN KEY (business_id, session_id, variant_id, previous_id)
    REFERENCES stock_count_observations(business_id, session_id, variant_id, id),
  CONSTRAINT stock_count_observation_batch_fk FOREIGN KEY (batch_id, business_id)
    REFERENCES inventory_batches(id, business_id),
  CONSTRAINT stock_count_observation_quantity_check CHECK (counted_quantity >= 0)
);
--> statement-breakpoint
CREATE INDEX stock_count_observations_latest_idx ON stock_count_observations (business_id, session_id, variant_id, id DESC);
--> statement-breakpoint
CREATE TABLE stock_transfer_receipts (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  transfer_id integer NOT NULL,
  request_id uuid NOT NULL,
  request_hash varchar(64) NOT NULL,
  lines jsonb NOT NULL,
  received_by integer NOT NULL REFERENCES users(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_transfer_receipts_request_uq UNIQUE (business_id, transfer_id, request_id),
  CONSTRAINT stock_transfer_receipts_transfer_fk FOREIGN KEY (transfer_id, business_id) REFERENCES stock_transfers(id, business_id)
);
--> statement-breakpoint
CREATE INDEX stock_transfer_receipts_transfer_idx ON stock_transfer_receipts (business_id, transfer_id, id);
