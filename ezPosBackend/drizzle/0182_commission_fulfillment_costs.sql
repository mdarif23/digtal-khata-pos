CREATE TABLE commission_fulfillment_costs (
  business_id integer NOT NULL,
  sale_id integer NOT NULL,
  delivery_amount numeric(14,2) CHECK (delivery_amount >= 0),
  packaging_amount numeric(14,2) NOT NULL CHECK (packaging_amount >= 0),
  reference varchar(160) NOT NULL,
  recorded_by integer NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, sale_id),
  FOREIGN KEY (sale_id, business_id) REFERENCES sales(id, business_id)
);
