ALTER TABLE channel_policies ADD COLUMN checkout jsonb;
--> statement-breakpoint
CREATE TABLE channel_payment_sessions (
  payment_id integer PRIMARY KEY REFERENCES online_order_payments(id) ON DELETE CASCADE,
  gateway_url jsonb NOT NULL, expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE channel_checkouts (
 id uuid PRIMARY KEY, business_id integer NOT NULL, integration_id integer NOT NULL,
 reference varchar(120) NOT NULL, fingerprint text NOT NULL, total numeric(12,2) NOT NULL CHECK(total>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(business_id,integration_id,reference), UNIQUE(id,business_id),
 FOREIGN KEY(integration_id,business_id) REFERENCES integrations(id,business_id)
);
--> statement-breakpoint
CREATE TABLE channel_shipments (
 checkout_id uuid NOT NULL, business_id integer NOT NULL, sale_id integer PRIMARY KEY,
 position smallint NOT NULL, UNIQUE(checkout_id,position),
 FOREIGN KEY(checkout_id,business_id) REFERENCES channel_checkouts(id,business_id),
 FOREIGN KEY(sale_id,business_id) REFERENCES sales(id,business_id)
);
--> statement-breakpoint
CREATE TABLE channel_exchange_requests (
 id uuid PRIMARY KEY, business_id integer NOT NULL, integration_id integer NOT NULL,
 sale_id integer NOT NULL, reference varchar(120) NOT NULL, fingerprint text NOT NULL,
 items jsonb NOT NULL, replacements jsonb NOT NULL, reason text NOT NULL,
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','declined','exchanged')),
 replacement_sale_id integer UNIQUE, reviewed_by integer REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz,
 UNIQUE(business_id,integration_id,reference),
 FOREIGN KEY(integration_id,business_id) REFERENCES integrations(id,business_id),
 FOREIGN KEY(sale_id,business_id) REFERENCES sales(id,business_id),
 FOREIGN KEY(replacement_sale_id,business_id) REFERENCES sales(id,business_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX channel_open_exchange ON channel_exchange_requests(sale_id) WHERE status='requested';
--> statement-breakpoint
CREATE TABLE channel_reconciliation_runs (
 id bigserial PRIMARY KEY, business_id integer NOT NULL, integration_id integer NOT NULL,
 business_day date NOT NULL, status text NOT NULL DEFAULT 'running', started_at timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz, summary jsonb NOT NULL DEFAULT '{}', UNIQUE(integration_id,business_day),
 FOREIGN KEY(integration_id,business_id) REFERENCES integrations(id,business_id)
);
--> statement-breakpoint
CREATE INDEX channel_receipts_pending ON channel_remote_orders(updated_at) WHERE status='processing';
