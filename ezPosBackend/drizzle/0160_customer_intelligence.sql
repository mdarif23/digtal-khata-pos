-- Identity links affect CRM attribution only. Historical source records stay intact.
CREATE TABLE crm_customer_links (
  business_id integer NOT NULL,
  source_id integer NOT NULL,
  target_id integer NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, source_id),
  FOREIGN KEY (source_id, business_id) REFERENCES customers (id, business_id),
  FOREIGN KEY (target_id, business_id) REFERENCES customers (id, business_id),
  CHECK (source_id <> target_id)
);
CREATE INDEX crm_customer_links_target_idx ON crm_customer_links (business_id, target_id);

CREATE TABLE crm_shopper_links (
  business_id integer NOT NULL REFERENCES businesses (id),
  shopper_id integer NOT NULL REFERENCES shoppers (id) ON DELETE CASCADE,
  customer_id integer NOT NULL,
  PRIMARY KEY (business_id, shopper_id),
  FOREIGN KEY (customer_id, business_id) REFERENCES customers (id, business_id)
);

CREATE TABLE crm_segments (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses (id),
  name varchar(100) NOT NULL,
  filters jsonb NOT NULL,
  UNIQUE (business_id, name)
);

CREATE TABLE crm_campaigns (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses (id),
  location_id integer NOT NULL,
  name varchar(100) NOT NULL,
  channel varchar(16) NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  status varchar(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'cancelled')),
  filters jsonb NOT NULL,
  message varchar(1000) NOT NULL,
  created_by integer NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, business_id),
  FOREIGN KEY (location_id, business_id) REFERENCES locations (id, business_id)
);
CREATE INDEX crm_campaigns_scope_idx ON crm_campaigns (business_id, location_id, id DESC);

CREATE TABLE crm_campaign_audience (
  business_id integer NOT NULL,
  campaign_id integer NOT NULL,
  customer_id integer NOT NULL,
  prepared_at timestamptz,
  PRIMARY KEY (campaign_id, customer_id),
  FOREIGN KEY (campaign_id, business_id) REFERENCES crm_campaigns (id, business_id),
  FOREIGN KEY (customer_id, business_id) REFERENCES customers (id, business_id)
);

CREATE TABLE crm_feedback (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  location_id integer NOT NULL,
  customer_id integer NOT NULL,
  category varchar(20) NOT NULL CHECK (category IN ('suggestion', 'complaint', 'praise')),
  rating integer CHECK (rating BETWEEN 1 AND 5),
  note varchar(1000) NOT NULL,
  created_by integer NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (customer_id, business_id) REFERENCES customers (id, business_id),
  FOREIGN KEY (location_id, business_id) REFERENCES locations (id, business_id)
);
CREATE INDEX crm_feedback_scope_idx ON crm_feedback (business_id, location_id, customer_id, id DESC);

CREATE INDEX crm_sales_scope_idx ON sales (business_id, location_id, created_at DESC)
  WHERE status IN ('completed', 'refunded');
CREATE INDEX crm_sales_customer_idx ON sales (business_id, customer_id, created_at DESC)
  WHERE status IN ('completed', 'refunded');
CREATE INDEX crm_sale_items_sale_idx ON sale_items (business_id, sale_id);
CREATE INDEX crm_refunds_sale_idx ON sale_refunds (business_id, sale_id, created_at);
