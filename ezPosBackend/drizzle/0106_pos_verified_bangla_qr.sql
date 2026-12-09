ALTER TABLE "pos_card_checkouts"
  ADD COLUMN "payment_method" varchar(20) NOT NULL DEFAULT 'card',
  ADD COLUMN "provider_invoice_id" varchar(50),
  ADD COLUMN "qr_payload" varchar(500),
  ADD CONSTRAINT "pos_card_checkouts_payment_method_check"
    CHECK ("payment_method" IN ('card', 'bangla_qr'));
