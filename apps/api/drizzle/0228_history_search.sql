-- pg_trgm is installed by 0226. Keep substring search on indexed expressions.
CREATE INDEX sales_invoice_search_idx ON sales USING gin (lower(invoice_number) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX purchases_number_search_idx ON purchases USING gin (lower(purchase_order_number) gin_trgm_ops);
