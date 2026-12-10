ALTER TABLE "payment_accounts"
  ADD COLUMN "restricted_amount" numeric(14,2),
  ADD CONSTRAINT "payment_accounts_restricted_amount_ck"
    CHECK ("restricted_amount" IS NULL OR ("restricted_amount" >= 0 AND "restricted_amount" < 'Infinity'::numeric));
