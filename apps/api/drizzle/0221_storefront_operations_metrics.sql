CREATE TABLE storefront_checkout_counts (
 storefront_id integer NOT NULL REFERENCES storefronts(id) ON DELETE CASCADE,
 hour_start timestamptz NOT NULL,
 method text NOT NULL CHECK (method IN ('pickup','cod','sslcommerz')),
 outcome text NOT NULL CHECK (outcome IN ('accepted','changed','rejected','error')),
 attempts bigint NOT NULL DEFAULT 1 CHECK(attempts>0),
 PRIMARY KEY(storefront_id,hour_start,method,outcome)
);
--> statement-breakpoint
CREATE INDEX storefront_checkout_age ON storefront_checkout_counts(hour_start);
