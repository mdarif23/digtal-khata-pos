ALTER TABLE "stock_transfer_items" ADD COLUMN "shipped_lots" jsonb;
--> statement-breakpoint
ALTER TABLE "inventory_batches"
  ADD COLUMN "source_batch_id" integer,
  ADD COLUMN "original_acquired_on" date,
  ADD COLUMN "transfer_expiry_known" boolean,
  ADD CONSTRAINT "inventory_batches_source_batch_business_fk"
    FOREIGN KEY ("source_batch_id", "business_id") REFERENCES "inventory_batches"("id", "business_id");
