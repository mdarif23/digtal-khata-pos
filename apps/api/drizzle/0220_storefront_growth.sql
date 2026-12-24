CREATE TABLE storefront_growth(
 storefront_id integer PRIMARY KEY REFERENCES storefronts(id) ON DELETE CASCADE,
 settings jsonb NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE storefront_members(
 shopper_id integer PRIMARY KEY REFERENCES shoppers(id) ON DELETE CASCADE,
 storefront_id integer NOT NULL REFERENCES storefronts(id) ON DELETE CASCADE,
 address_book jsonb NOT NULL DEFAULT '[]', wishlist integer[] NOT NULL DEFAULT '{}',
 alerts integer[] NOT NULL DEFAULT '{}', recovery boolean NOT NULL DEFAULT false,
 checkout_at timestamptz, reminded_at timestamptz, referral uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 UNIQUE(storefront_id,shopper_id)
);
--> statement-breakpoint
CREATE TABLE storefront_requests(
 id serial PRIMARY KEY, storefront_id integer NOT NULL, shopper_id integer NOT NULL,
 kind text NOT NULL CHECK(kind in ('review','return')), subject_id integer NOT NULL,
 rating integer CHECK(rating between 1 and 5), body text NOT NULL,
 status text NOT NULL DEFAULT 'pending', updated_by integer REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(storefront_id,shopper_id) REFERENCES storefront_members(storefront_id,shopper_id) ON DELETE CASCADE,
 UNIQUE(shopper_id,kind,subject_id)
);
--> statement-breakpoint
CREATE TABLE storefront_attribution(
 sale_id integer PRIMARY KEY REFERENCES sales(id) ON DELETE CASCADE,
 storefront_id integer NOT NULL REFERENCES storefronts(id) ON DELETE CASCADE,
 source text NOT NULL, campaign text, referral_id integer REFERENCES shoppers(id) ON DELETE SET NULL,
 coupon_id integer REFERENCES coupons(id), shipping_saved numeric(12,2) NOT NULL DEFAULT 0,
 ads_consent boolean NOT NULL DEFAULT false, event_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX storefront_attribution_store ON storefront_attribution(storefront_id,created_at);
--> statement-breakpoint
CREATE TABLE storefront_conversions(
 sale_id integer NOT NULL REFERENCES storefront_attribution(sale_id) ON DELETE CASCADE,
 destination text NOT NULL, status text NOT NULL, attempts integer NOT NULL DEFAULT 0,
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(sale_id,destination)
);
