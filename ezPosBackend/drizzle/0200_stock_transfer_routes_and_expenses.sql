CREATE TABLE stock_transfer_lanes (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  source_id integer NOT NULL,
  destination_id integer NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  lead_days integer NOT NULL DEFAULT 0,
  fixed_cost numeric(12,2) NOT NULL DEFAULT 0,
  variable_cost numeric(12,4) NOT NULL DEFAULT 0,
  minimum_quantity numeric(13,3) NOT NULL DEFAULT 0,
  maximum_quantity numeric(13,3),
  auto_draft boolean NOT NULL DEFAULT false,
  last_auto_draft_day date,
  CONSTRAINT stock_transfer_lanes_pair_uq UNIQUE (business_id, source_id, destination_id),
  CONSTRAINT stock_transfer_lanes_source_fk FOREIGN KEY (source_id, business_id) REFERENCES locations (id, business_id),
  CONSTRAINT stock_transfer_lanes_destination_fk FOREIGN KEY (destination_id, business_id) REFERENCES locations (id, business_id),
  CONSTRAINT stock_transfer_lanes_limits_check CHECK (source_id <> destination_id AND lead_days BETWEEN 0 AND 90
    AND fixed_cost >= 0 AND variable_cost >= 0 AND minimum_quantity >= 0
    AND (maximum_quantity IS NULL OR (maximum_quantity > 0 AND maximum_quantity >= minimum_quantity))
    AND (NOT auto_draft OR maximum_quantity IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE expenses ADD COLUMN stock_transfer_id integer,
  ADD CONSTRAINT expenses_stock_transfer_fk FOREIGN KEY (stock_transfer_id, business_id) REFERENCES stock_transfers (id, business_id);
--> statement-breakpoint
CREATE INDEX expenses_stock_transfer_idx ON expenses (business_id, stock_transfer_id, expense_date)
  WHERE stock_transfer_id IS NOT NULL AND deleted_at IS NULL;
