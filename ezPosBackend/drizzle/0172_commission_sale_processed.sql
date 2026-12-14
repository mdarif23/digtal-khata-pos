ALTER TABLE sales ADD COLUMN commission_calculated_at timestamptz;
--> statement-breakpoint
UPDATE sales s SET commission_calculated_at = COALESCE(s.created_at, now())
WHERE EXISTS (SELECT 1 FROM commission_entries e WHERE e.sale_id=s.id AND e.business_id=s.business_id);
--> statement-breakpoint
CREATE INDEX commission_sales_date_idx ON sales (business_id, purchase_date)
  WHERE status IN ('completed', 'refunded') AND (salesperson_user_id IS NOT NULL OR commission_attribution IS NOT NULL);
