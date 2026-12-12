ALTER TABLE inventory_expiry_policies ADD COLUMN require_exact_batch boolean;
--> statement-breakpoint
CREATE TABLE inventory_lot_recalls (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  lot_id integer NOT NULL,
  variant_id integer NOT NULL,
  request_key uuid NOT NULL,
  reason varchar(500) NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (lot_id, business_id),
  UNIQUE (business_id, request_key),
  FOREIGN KEY (lot_id, business_id, variant_id)
    REFERENCES inventory_manufacturer_lots (id, business_id, variant_id)
);
--> statement-breakpoint
CREATE TABLE inventory_batch_quality_cases (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  batch_id integer NOT NULL,
  open_quantity double precision NOT NULL CHECK (open_quantity >= 0 AND open_quantity < 'Infinity'::float8),
  UNIQUE (id, business_id, batch_id),
  FOREIGN KEY (batch_id, business_id) REFERENCES inventory_batches(id, business_id)
);
--> statement-breakpoint
CREATE INDEX inventory_batch_quality_cases_open_idx ON inventory_batch_quality_cases (batch_id, business_id)
  WHERE open_quantity > 0;
--> statement-breakpoint
CREATE TABLE inventory_batch_quality_events (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  batch_id integer NOT NULL,
  location_id integer NOT NULL,
  case_id integer,
  actor_user_id integer NOT NULL REFERENCES users(id),
  action varchar(16) NOT NULL CHECK (action IN ('quarantine', 'release', 'dispose')),
  quantity double precision NOT NULL CHECK (quantity > 0 AND quantity < 'Infinity'::float8),
  unit_cost numeric(14,6) CHECK (unit_cost >= 0),
  reason varchar(500) NOT NULL,
  request_key uuid NOT NULL,
  request_hash varchar(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, request_key),
  CHECK ((action = 'dispose') = (unit_cost IS NOT NULL)),
  CHECK (action = 'dispose' OR case_id IS NOT NULL),
  FOREIGN KEY (batch_id, business_id) REFERENCES inventory_batches(id, business_id),
  FOREIGN KEY (location_id, business_id) REFERENCES locations(id, business_id),
  FOREIGN KEY (case_id, business_id, batch_id) REFERENCES inventory_batch_quality_cases(id, business_id, batch_id)
);
--> statement-breakpoint
CREATE INDEX inventory_batch_quality_events_history_idx ON inventory_batch_quality_events (batch_id, business_id, created_at DESC, id DESC);
