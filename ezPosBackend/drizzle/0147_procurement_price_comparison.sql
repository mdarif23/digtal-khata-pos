ALTER TABLE "supplier_purchase_units"
  ADD COLUMN "price_tiers" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT "supplier_purchase_units_price_tiers_check" CHECK (
    CASE WHEN jsonb_typeof("price_tiers") = 'array'
      THEN jsonb_array_length("price_tiers") <= 20 AND ("quoted_price" IS NOT NULL OR "price_tiers" = '[]'::jsonb)
      ELSE false END
  );
--> statement-breakpoint
CREATE INDEX "supplier_products_variant_idx" ON "supplier_products" ("business_id","variant_id","supplier_id");
--> statement-breakpoint
CREATE INDEX "purchase_receiving_records_price_history_idx" ON "purchase_receiving_records" ("business_id","location_id","variant_id","created_at" DESC,"id" DESC)
  WHERE "accepted_quantity" > 0;
