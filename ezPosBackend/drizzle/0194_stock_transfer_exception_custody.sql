ALTER TABLE stock_transfer_shipment_items ADD COLUMN resolved_serials jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
CREATE TABLE stock_transfer_exceptions (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  transfer_id integer NOT NULL,
  item_id integer NOT NULL,
  shipment_id integer,
  kind varchar(12) NOT NULL,
  quantity integer NOT NULL,
  lots jsonb NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by integer REFERENCES users(id),
  resolution text,
  CONSTRAINT stock_transfer_exceptions_kind_check CHECK (kind IN ('damaged', 'missing', 'expired') AND quantity > 0),
  CONSTRAINT stock_transfer_exceptions_line_fk FOREIGN KEY (business_id, transfer_id, item_id)
    REFERENCES stock_transfer_items(business_id, transfer_id, id),
  CONSTRAINT stock_transfer_exceptions_shipment_fk FOREIGN KEY (business_id, transfer_id, shipment_id)
    REFERENCES stock_transfer_shipments(business_id, transfer_id, id)
);
--> statement-breakpoint
CREATE INDEX stock_transfer_exceptions_order_idx ON stock_transfer_exceptions (business_id, transfer_id);
