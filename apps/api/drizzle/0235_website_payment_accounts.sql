-- Extend the existing captured-only rule to website merchant accounts.
-- Existing hosted and POS rows continue to satisfy the same conditions.
ALTER TABLE sale_payment_intents DROP CONSTRAINT sale_payment_intents_method_valid,
 ADD CONSTRAINT sale_payment_intents_method_valid CHECK (
 method IN ('bangla_qr','card') OR
 (method='sslcommerz' AND (provider IN ('hosted_mock','hosted_sslcommerz') OR provider ~ '^web_[a-f0-9]{24}$')
  AND status='captured' AND captured_sale_payment_id IS NOT NULL));
--> statement-breakpoint
CREATE INDEX channel_payment_verified_reference ON online_order_payments(provider,val_id)
 WHERE status='succeeded' AND val_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX channel_sales_site_branch ON sales(business_id,integration_id,location_id)
 WHERE integration_id IS NOT NULL;
