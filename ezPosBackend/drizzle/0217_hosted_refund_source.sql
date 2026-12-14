ALTER TABLE sale_payment_intents DROP CONSTRAINT sale_payment_intents_method_valid,
 ADD CONSTRAINT sale_payment_intents_method_valid CHECK (
 method IN ('bangla_qr','card') OR
 (method='sslcommerz' AND provider IN ('hosted_mock','hosted_sslcommerz')
  AND status='captured' AND captured_sale_payment_id IS NOT NULL));
