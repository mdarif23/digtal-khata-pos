CREATE TABLE "supplier_commercial_terms" (
  "supplier_id" integer PRIMARY KEY,
  "business_id" integer NOT NULL,
  "payment_term_days" integer,
  "standard_delivery_fee" numeric(12,2),
  "free_delivery_minimum" numeric(12,2),
  "advance_payment_percent" numeric(5,2),
  "return_policy" text,
  "currency" varchar(3) NOT NULL,
  CONSTRAINT "supplier_commercial_terms_supplier_fk" FOREIGN KEY ("supplier_id","business_id") REFERENCES "suppliers"("id","business_id"),
  CONSTRAINT "supplier_commercial_terms_values_check" CHECK (
    "payment_term_days" BETWEEN 0 AND 365 AND "advance_payment_percent" BETWEEN 0 AND 100
    AND "standard_delivery_fee" >= 0 AND "free_delivery_minimum" >= 0
  )
);
--> statement-breakpoint
CREATE TABLE "supplier_products" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "supplier_id" integer NOT NULL,
  "variant_id" integer NOT NULL,
  "supplier_code" varchar(100),
  "supplier_name" varchar(150),
  "supplier_barcode" varchar(100),
  "availability" varchar(20) NOT NULL DEFAULT 'unknown',
  "availability_checked_on" date,
  "notes" text,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "supplier_products_id_business_uq" UNIQUE ("id","business_id"),
  CONSTRAINT "supplier_products_pair_uq" UNIQUE ("business_id","supplier_id","variant_id"),
  CONSTRAINT "supplier_products_supplier_fk" FOREIGN KEY ("supplier_id","business_id") REFERENCES "suppliers"("id","business_id"),
  CONSTRAINT "supplier_products_variant_fk" FOREIGN KEY ("variant_id","business_id") REFERENCES "product_variants"("id","business_id"),
  CONSTRAINT "supplier_products_availability_check" CHECK (
    "availability" IN ('unknown','available','unavailable','discontinued')
    AND ("availability" = 'unknown') = ("availability_checked_on" IS NULL)
  )
);
--> statement-breakpoint
CREATE TABLE "supplier_purchase_units" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "supplier_product_id" integer NOT NULL,
  "uom_conversion_id" integer,
  "unit_name" varchar(100) NOT NULL,
  "conversion_factor" numeric(14,6) NOT NULL,
  "minimum_quantity" numeric(14,6),
  "order_increment" numeric(14,6),
  "quoted_price" numeric(14,2),
  "quoted_on" date,
  "valid_through" date,
  "currency" varchar(3) NOT NULL,
  CONSTRAINT "supplier_purchase_units_product_fk" FOREIGN KEY ("supplier_product_id","business_id") REFERENCES "supplier_products"("id","business_id") ON DELETE CASCADE,
  CONSTRAINT "supplier_purchase_units_uom_fk" FOREIGN KEY ("uom_conversion_id","business_id") REFERENCES "product_unit_conversions"("id","business_id"),
  CONSTRAINT "supplier_purchase_units_values_check" CHECK (
    "conversion_factor" > 0 AND "minimum_quantity" > 0 AND "order_increment" > 0 AND "quoted_price" >= 0
  ),
  CONSTRAINT "supplier_purchase_units_quote_dates_check" CHECK (
    ("quoted_price" IS NULL) = ("quoted_on" IS NULL)
    AND ("valid_through" IS NULL OR ("quoted_on" IS NOT NULL AND "valid_through" >= "quoted_on"))
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_purchase_units_offer_uq" ON "supplier_purchase_units" ("supplier_product_id", coalesce("uom_conversion_id",0));
--> statement-breakpoint
CREATE TABLE "supplier_service_locations" (
  "business_id" integer NOT NULL,
  "supplier_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  CONSTRAINT "supplier_service_locations_uq" UNIQUE ("business_id","supplier_id","location_id"),
  CONSTRAINT "supplier_service_locations_supplier_fk" FOREIGN KEY ("supplier_id","business_id") REFERENCES "suppliers"("id","business_id"),
  CONSTRAINT "supplier_service_locations_location_fk" FOREIGN KEY ("location_id","business_id") REFERENCES "locations"("id","business_id")
);
--> statement-breakpoint
CREATE TABLE "preferred_suppliers" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "supplier_id" integer NOT NULL,
  "product_id" integer,
  "variant_id" integer,
  "location_id" integer,
  CONSTRAINT "preferred_suppliers_scope_uq" UNIQUE NULLS NOT DISTINCT ("business_id","location_id","product_id","variant_id"),
  CONSTRAINT "preferred_suppliers_supplier_fk" FOREIGN KEY ("supplier_id","business_id") REFERENCES "suppliers"("id","business_id"),
  CONSTRAINT "preferred_suppliers_product_fk" FOREIGN KEY ("product_id","business_id") REFERENCES "products"("id","business_id"),
  CONSTRAINT "preferred_suppliers_variant_fk" FOREIGN KEY ("variant_id","business_id") REFERENCES "product_variants"("id","business_id"),
  CONSTRAINT "preferred_suppliers_location_fk" FOREIGN KEY ("location_id","business_id") REFERENCES "locations"("id","business_id"),
  CONSTRAINT "preferred_suppliers_scope_check" CHECK ("product_id" IS NULL OR "variant_id" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "purchase_delivery_commitments" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "purchase_id" integer NOT NULL,
  "supplier_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  "purchase_revision" integer NOT NULL,
  "promised_date" date NOT NULL,
  "confirmed_on" date NOT NULL,
  "source" varchar(20) NOT NULL,
  "evidence_note" varchar(500) NOT NULL,
  "ordered_lines" jsonb NOT NULL,
  "request_id" uuid NOT NULL,
  "recorded_by" integer NOT NULL REFERENCES "users"("id"),
  "recorded_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "purchase_delivery_commitments_request_uq" UNIQUE ("business_id","purchase_id","request_id"),
  CONSTRAINT "purchase_delivery_commitments_source_check" CHECK ("source" IN ('phone','email','whatsapp','in_person','other')),
  CONSTRAINT "purchase_delivery_commitments_purchase_fk" FOREIGN KEY ("purchase_id","business_id") REFERENCES "purchases"("id","business_id"),
  CONSTRAINT "purchase_delivery_commitments_supplier_fk" FOREIGN KEY ("supplier_id","business_id") REFERENCES "suppliers"("id","business_id"),
  CONSTRAINT "purchase_delivery_commitments_location_fk" FOREIGN KEY ("location_id","business_id") REFERENCES "locations"("id","business_id")
);
--> statement-breakpoint
CREATE INDEX "purchase_delivery_commitments_history_idx" ON "purchase_delivery_commitments" ("business_id","purchase_id","id");
--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "currency" varchar(3);
--> statement-breakpoint
ALTER TABLE "purchase_receiving_records"
  ADD COLUMN "currency" varchar(3),
  ADD CONSTRAINT "purchase_receiving_records_provenance_uq" UNIQUE ("id","business_id","purchase_item_id");
--> statement-breakpoint
ALTER TABLE "inventory_batches"
  ADD COLUMN "receiving_record_id" integer,
  ADD CONSTRAINT "inventory_batches_receipt_item_check" CHECK ("receiving_record_id" IS NULL OR "purchase_item_id" IS NOT NULL),
  ADD CONSTRAINT "inventory_batches_receipt_item_fk" FOREIGN KEY ("receiving_record_id","business_id","purchase_item_id")
    REFERENCES "purchase_receiving_records" ("id","business_id","purchase_item_id");
--> statement-breakpoint
CREATE INDEX "inventory_batches_receiving_record_idx" ON "inventory_batches" ("receiving_record_id") WHERE "receiving_record_id" IS NOT NULL;
