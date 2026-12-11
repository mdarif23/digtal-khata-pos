CREATE TABLE crm_prediction_snapshots (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  location_id integer NOT NULL,
  customer_id integer NOT NULL,
  model varchar(30) NOT NULL,
  as_of date NOT NULL,
  purchase_from date NOT NULL,
  purchase_to date NOT NULL,
  observations integer NOT NULL CHECK (observations >= 3),
  revenue_90d_minor bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, location_id, customer_id, model, as_of),
  FOREIGN KEY (customer_id, business_id) REFERENCES customers (id, business_id),
  FOREIGN KEY (location_id, business_id) REFERENCES locations (id, business_id),
  CHECK (purchase_from <= purchase_to)
);
