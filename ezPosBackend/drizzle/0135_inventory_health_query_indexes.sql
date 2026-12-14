CREATE INDEX IF NOT EXISTS "sale_batch_consumptions_health_variant_idx"
  ON "sale_item_batch_consumptions" ("business_id", "variant_id", "sale_item_id", "sale_id")
  WHERE "quantity" > 0 AND "quantity" < 'Infinity'::float8;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_batches_health_live_scope_idx"
  ON "inventory_batches" ("business_id", "location_id", "variant_id", "expiry_date", "id")
  WHERE "quantity_remaining" > 0 AND "quantity_remaining" < 'Infinity'::float8;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "serial_numbers_health_in_stock_batch_idx"
  ON "serial_numbers" ("business_id", "batch_id", "id")
  WHERE "status" = 'in_stock';
