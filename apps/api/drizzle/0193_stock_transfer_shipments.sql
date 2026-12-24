ALTER TABLE stock_transfer_items ADD CONSTRAINT stock_transfer_items_order_line_uq UNIQUE (business_id, transfer_id, id);
--> statement-breakpoint
CREATE TABLE stock_transfer_shipments (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  transfer_id integer NOT NULL,
  request_id uuid NOT NULL,
  request_hash varchar(64) NOT NULL,
  expected_date date,
  shipped_by integer NOT NULL REFERENCES users(id),
  shipped_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_transfer_shipments_order_id_uq UNIQUE (business_id, transfer_id, id),
  CONSTRAINT stock_transfer_shipments_request_uq UNIQUE (business_id, transfer_id, request_id),
  CONSTRAINT stock_transfer_shipments_order_fk FOREIGN KEY (business_id, transfer_id) REFERENCES stock_transfers(business_id, id)
);
--> statement-breakpoint
CREATE TABLE stock_transfer_shipment_items (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  transfer_id integer NOT NULL,
  shipment_id integer NOT NULL,
  item_id integer NOT NULL,
  quantity integer NOT NULL,
  quantity_resolved integer NOT NULL DEFAULT 0,
  lots jsonb NOT NULL,
  CONSTRAINT stock_transfer_shipment_items_line_uq UNIQUE (business_id, transfer_id, shipment_id, item_id),
  CONSTRAINT stock_transfer_shipment_items_quantity_check CHECK (quantity > 0 AND quantity_resolved BETWEEN 0 AND quantity),
  CONSTRAINT stock_transfer_shipment_items_shipment_fk FOREIGN KEY (business_id, transfer_id, shipment_id)
    REFERENCES stock_transfer_shipments(business_id, transfer_id, id),
  CONSTRAINT stock_transfer_shipment_items_order_line_fk FOREIGN KEY (business_id, transfer_id, item_id)
    REFERENCES stock_transfer_items(business_id, transfer_id, id)
);
