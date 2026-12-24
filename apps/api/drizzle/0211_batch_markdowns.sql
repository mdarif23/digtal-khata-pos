CREATE TABLE inventory_batch_markdowns (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  batch_id integer NOT NULL,
  list_price numeric(18,6) NOT NULL CHECK (list_price > 0),
  offer_price numeric(16,2) NOT NULL CHECK (offer_price > 0 AND offer_price < list_price),
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on),
  reason varchar(500) NOT NULL,
  proposed_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  state varchar(12) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','cancelled')),
  reviewed_by integer REFERENCES users(id),
  reviewed_at timestamptz,
  cancelled_by integer REFERENCES users(id),
  cancelled_at timestamptz,
  UNIQUE (id, business_id),
  FOREIGN KEY (batch_id, business_id) REFERENCES inventory_batches(id, business_id)
);
--> statement-breakpoint
CREATE INDEX inventory_batch_markdowns_lookup ON inventory_batch_markdowns (business_id, batch_id, state, ends_on);
--> statement-breakpoint
CREATE TABLE batch_markdown_allocations (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  markdown_id integer NOT NULL,
  sale_item_id integer NOT NULL UNIQUE,
  quantity double precision NOT NULL CHECK (quantity > 0 AND quantity < 'Infinity'::float8),
  net_revenue numeric(18,2) NOT NULL,
  unit_cost numeric(18,6) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (markdown_id, business_id) REFERENCES inventory_batch_markdowns(id, business_id),
  FOREIGN KEY (sale_item_id, business_id) REFERENCES sale_items(id, business_id)
);
--> statement-breakpoint
CREATE INDEX batch_markdown_allocations_offer ON batch_markdown_allocations (business_id, markdown_id);
