CREATE INDEX product_variants_catalog_page_idx ON product_variants (business_id, product_id, id);
--> statement-breakpoint
CREATE INDEX sales_history_page_idx ON sales (business_id, created_at DESC, id DESC);
