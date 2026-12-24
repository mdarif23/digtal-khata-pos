ALTER TABLE sales
  ADD COLUMN cod_confirm_by timestamptz,
  ADD COLUMN gateway_expires_at timestamptz,
  ADD COLUMN pickup_ready_hours integer,
  ADD CONSTRAINT hosted_deadlines_check CHECK (
    (cod_confirm_by IS NULL OR gateway_expires_at IS NULL) AND
    (pickup_ready_hours IS NULL OR pickup_ready_hours BETWEEN 1 AND 168)
  );
--> statement-breakpoint
UPDATE sales s SET gateway_expires_at = COALESCE(
 (SELECT min(expires_at) FROM inventory_reservations WHERE sale_id=s.id AND status IN ('active','expired')),
 p.created_at + interval '30 minutes')
FROM online_order_payments p
WHERE s.id=p.sale_id AND s.business_id=p.business_id AND s.status='pending'
  AND s.channel='custom_storefront' AND s.pickup_storefront_id IS NULL;
--> statement-breakpoint
CREATE INDEX sales_hosted_deadline_idx ON sales (coalesce(cod_confirm_by,gateway_expires_at),id)
 WHERE status='pending' AND (cod_confirm_by IS NOT NULL OR gateway_expires_at IS NOT NULL);
