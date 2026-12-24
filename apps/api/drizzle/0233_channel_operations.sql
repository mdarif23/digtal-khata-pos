CREATE TABLE channel_policies (
 integration_id integer PRIMARY KEY, business_id integer NOT NULL, revision integer NOT NULL DEFAULT 1,
 location_id integer NOT NULL REFERENCES locations(id), currency varchar(3) NOT NULL DEFAULT 'BDT' CHECK(currency='BDT'),
 buffer integer NOT NULL DEFAULT 0 CHECK(buffer>=0), product_ids integer[],
 price_mode text NOT NULL DEFAULT 'channel' CHECK(price_mode IN ('base','channel')),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(integration_id,business_id) REFERENCES integrations(id,business_id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE integration_sync_jobs ADD COLUMN lease_id uuid, ADD COLUMN lease_until timestamptz,
 ADD COLUMN policy_version integer, ADD COLUMN source_key text;
--> statement-breakpoint
CREATE UNIQUE INDEX channel_active_job ON integration_sync_jobs(integration_id,source_key)
 WHERE source_key IS NOT NULL AND status IN ('queued','running');
--> statement-breakpoint
ALTER TABLE webhook_deliveries ADD COLUMN lease_id uuid, ADD COLUMN lease_until timestamptz,
 ADD COLUMN delivered_at timestamptz, ADD COLUMN replay_count integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE webhook_endpoints ADD COLUMN integration_id integer REFERENCES integrations(id);
--> statement-breakpoint
CREATE TABLE channel_api_windows (
 key_id integer PRIMARY KEY REFERENCES storefront_api_keys(id) ON DELETE CASCADE,
 window_start timestamptz NOT NULL, hits integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE channel_remote_orders (
 integration_id integer NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
 external_id text NOT NULL, modified_at timestamptz, fingerprint text NOT NULL,
 status text NOT NULL, reason text, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(integration_id,external_id)
);
--> statement-breakpoint
CREATE TABLE channel_sandbox_orders (
 id serial PRIMARY KEY, key_id integer NOT NULL REFERENCES storefront_api_keys(id) ON DELETE CASCADE,
 reference varchar(120) NOT NULL, fingerprint text NOT NULL, quantity integer NOT NULL CHECK(quantity>0),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(key_id,reference)
);
--> statement-breakpoint
ALTER TABLE storefront_api_keys ADD COLUMN sandbox_only boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE integrations ADD COLUMN hook_ids integer[] NOT NULL DEFAULT '{}', ADD COLUMN verified_at timestamptz,
 ADD COLUMN sync_after timestamptz NOT NULL DEFAULT now(), ADD COLUMN order_cursor timestamptz;
--> statement-breakpoint
CREATE TABLE channel_publications (
 integration_id integer NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
 product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 stage text NOT NULL, changed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(integration_id,product_id)
);
