ALTER TABLE "customers" ADD CONSTRAINT "customers_id_business_uq" UNIQUE ("id", "business_id");
--> statement-breakpoint
ALTER TABLE "brands" ADD CONSTRAINT "brands_id_business_uq" UNIQUE ("id", "business_id");
--> statement-breakpoint
CREATE TABLE "price_lists" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses" ("id") ON DELETE CASCADE,
  "name" varchar(80) NOT NULL,
  "kind" varchar(10) NOT NULL,
  "priority" integer NOT NULL DEFAULT 0,
  "is_active" boolean NOT NULL DEFAULT true,
  "revision" integer NOT NULL DEFAULT 1,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "price_lists_id_business_uq" UNIQUE ("id", "business_id"),
  CONSTRAINT "price_lists_name_uq" UNIQUE ("business_id", "name"),
  CONSTRAINT "price_lists_kind_check" CHECK ("kind" IN ('retail', 'wholesale'))
);
--> statement-breakpoint
CREATE TABLE "price_list_rules" (
  "id" serial PRIMARY KEY,
  "list_id" integer NOT NULL,
  "business_id" integer NOT NULL,
  "variant_id" integer,
  "product_id" integer,
  "category_id" integer,
  "brand_id" integer,
  "min_quantity" numeric(15,3) NOT NULL DEFAULT 0,
  "max_quantity" numeric(15,3),
  "method" varchar(12) NOT NULL,
  "value" numeric(15,3) NOT NULL,
  CONSTRAINT "plr_list_fk" FOREIGN KEY ("list_id", "business_id") REFERENCES "price_lists" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "plr_variant_fk" FOREIGN KEY ("variant_id", "business_id") REFERENCES "product_variants" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "plr_product_fk" FOREIGN KEY ("product_id", "business_id") REFERENCES "products" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "plr_category_fk" FOREIGN KEY ("category_id", "business_id") REFERENCES "categories" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "plr_brand_fk" FOREIGN KEY ("brand_id", "business_id") REFERENCES "brands" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "plr_scope_check" CHECK (num_nonnulls("variant_id", "product_id", "category_id", "brand_id") <= 1),
  CONSTRAINT "plr_quantity_check" CHECK ("min_quantity" >= 0 AND ("max_quantity" IS NULL OR "max_quantity" >= "min_quantity")),
  CONSTRAINT "plr_method_check" CHECK (
    ("method" = 'fixed' AND "value" >= 0 AND "value" = round("value", 2))
    OR ("method" = 'amount' AND "value" = round("value", 2))
    OR ("method" = 'percentage' AND "value" >= -100)
    OR ("method" = 'markup' AND "value" >= 0)
    OR ("method" = 'margin' AND "value" >= 0 AND "value" < 100))
);
--> statement-breakpoint
CREATE INDEX "price_list_rules_business_list_idx" ON "price_list_rules" ("business_id", "list_id");
--> statement-breakpoint
CREATE TABLE "price_list_assignments" (
  "id" serial PRIMARY KEY,
  "list_id" integer NOT NULL,
  "business_id" integer NOT NULL,
  "customer_id" integer,
  "group_id" integer,
  "location_id" integer,
  "channel" varchar(20),
  CONSTRAINT "pla_list_fk" FOREIGN KEY ("list_id", "business_id") REFERENCES "price_lists" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "pla_customer_fk" FOREIGN KEY ("customer_id", "business_id") REFERENCES "customers" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "pla_group_fk" FOREIGN KEY ("group_id", "business_id") REFERENCES "customer_groups" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "pla_location_fk" FOREIGN KEY ("location_id", "business_id") REFERENCES "locations" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "pla_channel_check" CHECK ("channel" IN ('pos', 'custom_storefront', 'woocommerce')),
  CONSTRAINT "pla_audience_check" CHECK (num_nonnulls("customer_id", "group_id") <= 1)
);
--> statement-breakpoint
CREATE INDEX "price_list_assignments_business_list_idx" ON "price_list_assignments" ("business_id", "list_id");
