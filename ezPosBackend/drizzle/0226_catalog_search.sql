CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE INDEX products_name_search_idx ON products USING gin (lower(name) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX variants_sku_search_idx ON product_variants USING gin (lower(sku) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX variants_barcode_search_idx ON product_variants USING gin (lower(barcode) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX products_business_page_idx ON products (business_id, id);
