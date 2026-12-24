ALTER TABLE "sale_payments"
  DROP CONSTRAINT "sale_payments_amount_positive",
  DROP CONSTRAINT "sale_payments_method_valid",
  ADD CONSTRAINT "sale_payments_amount_direction" CHECK (
    ("payment_method" = 'delivery_fee_refund' AND "amount" < 0)
    OR ("payment_method" <> 'delivery_fee_refund' AND "amount" > 0)
  ),
  ADD CONSTRAINT "sale_payments_method_valid" CHECK ("payment_method" IN (
    'cash', 'bangla_qr', 'card', 'store_credit', 'loyalty_points', 'gift_card',
    'sslcommerz', 'woocommerce', 'steadfast', 'delivery_fee_refund'
  ));
